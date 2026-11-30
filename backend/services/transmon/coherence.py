"""A transmon's T1 / T2 budget from its circuit.

The budget is fast (closed forms and a 61-state diagonalization), so it can be swept over flux and redone on every
change of the design.

Conventions
-----------
Golden rule, Γ = ``|<f|A|i>|²`` S_λ(ω) / ħ² for H_int = A λ, with S two-sided and unsymmetrized (Koch et al. PRA 76,
042319 (2007) eq. 4.13; scqubits' noise module is the same). A resistor R gives current noise S_I(ω) = 2ħω (1 + n) / R
and voltage noise S_V = 2ħω R (1 + n), with n the Bose occupation at the bath temperature. T1 is 1 / (Γ↓ + Γ↑), the up
rate having n instead of 1 + n.

Relaxation
----------
- Purcell, per resonator: derived here from the lumped circuit of a qubit coupled through a capacitance C_g to a
  parallel L_r C_r G resonator, using Γ = Re Y(ω_q) / C_Σ with Y the admittance the qubit sees (Houck et al. PRL 101,
  080502 (2008)). To first order in C_g, with g = (C_g / 2) sqrt(ω_q ω_r / (C_Σ C_r)) and κ = G(ω_r) / C_r, this is
  Γ = κ (g/Δ)² (ω_q/ω_r) (2ω_q / (ω_q + ω_r))² F, where F = G(ω_q) / G(ω_r) is how the resonator's loss conductance
  changes between the two frequencies. F = (ω_q/ω_r)² when the loss to the feedline comes through a capacitance (the
  conductance grows as ω²), (ω_r/ω_q)² through an inductive coupling (a coupled-line tee by a λ/4's shorted end), and
  1 for a resistor. The frequency factors are what the full circuit keeps beyond the rotating-wave κ (g/Δ)²: for a
  resistor they give about 0.5 at 5 GHz / 7 GHz.
- A capacitively coupled line (drive, charge, a flux line's open end, a feedline passing the pads): H_int = 2e β n V,
  Γ↓ = (2e β / ħ)² ``|n01|²`` S_V(ω), which is ω² Cc² R / CΣ for a grounded harmonic qubit. β is the share of the line's
  voltage across the junction (given by the user) and R the impedance the line presents (50 Ω, 25 Ω for a through
  feedline).
- A flux line's mutual inductance M to the SQUID: Γ↓ = M² ``|<0|∂H/∂Φ|1>|²`` S_I(ω) / ħ², the matrix element in the
  irrotational gauge (You, Sauls & Koch PRB 99, 174512 (2019)). With C ∝ EJ it vanishes at integer flux.
- Dielectric loss: Γ = ω Σ p_i tan δ_i over the surfaces (MA, MS, SA) and the substrate(s).
- Quasiparticles (Catelani et al. PRB 84, 064517 (2011)): for one junction, eq. 55,
  Γ = (ω_p² / ω_10) (x_qp / π) sqrt(2Δ / ħω_10); for a SQUID, eq. 126,
  Γ = (x_qp / 2π) sqrt(2Δ / ħω_p(Φ)) (ω_p²(Φ) + ω_p²(0)) / ω_p(Φ), with ω_p = sqrt(8 EJ EC) / ħ.
- Any other loss as a Q.

Dephasing
---------
- 1/f noise in λ (flux in Φ0, offset charge in e, each junction's Ic relative), S_λ(ω) = 2π A² / ``|ω|``. The coherence
  decays as exp(-t² / 2Tφ²) with (Groszkowski et al. NJP 20, 043053 (2018) eq. 13)
  1/Tφ² = 2 A² (∂_λω)² ``|ln ω_ir t|`` + 2 A⁴ (∂²_λω)² [ln²(ω_uv/ω_ir) + 2 ln²(ω_ir t)]. A Hahn echo leaves
  1/Tφ² = 2 ln 2 A² (∂_λω)² (first order). For charge, ∂ω/∂ng is taken at its largest, π ε01, with ε01 the 0-1 band
  over ng.
- Thermal photons in each resonator (Clerk & Utami PRA 75, 042302 (2007)), white:
  Γφ = (κ/2) Re[sqrt((1 + 2iχ/κ)² + 8iχ n_th/κ) - 1], 2χ being the resonator's shift between ``|0>`` and ``|1>``.

T2 is the time at which exp(-t / 2T1 - Γφ t - t² / 2Tφ²) reaches 1/e, for Ramsey and with the echo's 1/f rates.
"""
from __future__ import annotations

import math

import numpy as np

from backend.services import blas
from backend.services.transmon import hamiltonian as hm
from backend.services.transmon.hamiltonian import E, H, HBAR, KB, PHI0, TransmonError

DEFAULTS = {
    'temperature_mk': 20.0,  # the resistive baths (lines, feedline)
    'resonator_t_mk': 50.0,  # the resonators' photon temperature (n_th ~ 1e-3 at 7 GHz)
    'a_flux_uphi0': 2.0,  # 1/f flux noise at 1 Hz (1-5 µΦ0; Braumüller et al. 2020: 1.5-1.8 for a 32 µm loop, 2 µm arms)
    'a_charge_e': 1e-4,
    'a_ic': 1e-7,  # relative, per junction
    't_exp_us': 10.0,  # the measurement time in the 1/f logs
    'f_ir_hz': 1.0,
    'f_uv_ghz': 3.0,
    'x_qp': 1e-8,  # 1e-9 (well shielded) .. 1e-6 (poorly)
    'delta_uev': hm.DELTA_AL_UEV,
    'substrate_tan_delta': 1e-7,
}
FLUX_REF = (32.0, 2.0, 1.7)  # Braumüller et al.: loop perimeter, arm width (µm) and the A they measured (µΦ0)

_BOSE_EXPONENT_MAX = 700.0  # above this ħω/kT the occupation is 0 (and expm1 would overflow)
_DEFAULT_LINE_OHM = 50.0
_IC_STEP = 1e-5  # relative step of a junction's EJ for the critical-current noise derivative


def _num(d: dict, key: str, default=None):
    """Read d[key] as a float; `default` when absent or empty."""
    v = (d or {}).get(key)
    if v in (None, ''):
        return default
    try:
        return float(v)
    except (TypeError, ValueError):
        raise TransmonError(f'{key}: not a number') from None


def bose(f_ghz: float, t_mk: float) -> float:
    """The Bose occupation of a mode at f_ghz and temperature t_mk (0 at or below 0 K)."""
    if not t_mk or t_mk <= 0:
        return 0.0
    x = H * f_ghz * 1e9 / (KB * t_mk * 1e-3)
    return 1.0 / math.expm1(x) if x < _BOSE_EXPONENT_MAX else 0.0


def _time_us(rate: float) -> float | None:
    """The time 1 / rate in µs, None for a rate that is not positive."""
    return 1e6 / rate if rate > 0 else None


# ------------------------------------------------------------------ relaxation channels

def purcell_gamma(f_q: float, f_r: float, g_mhz: float, kappa_mhz: float, kind: str = 'quarter',
                  coupling: str | None = None) -> float:
    """Purcell decay rate (1/s) through one resonator (see the module docstring).

    Parameters
    ----------
    f_q, f_r : float
        Qubit and resonator frequencies, GHz.
    g_mhz, kappa_mhz : float
        Coupling and resonator linewidth, MHz (as /2π).
    kind : str
        'quarter' or 'half'.
    coupling : str, optional
        How the resonator couples to the feedline: 'inductive', 'capacitive' or 'resistive'. Inductive by default for
        a λ/4 (coupled at its shorted end), capacitive for a λ/2.
    """
    if not (g_mhz and kappa_mhz):
        return 0.0
    wq, wr = 2 * math.pi * f_q * 1e9, 2 * math.pi * f_r * 1e9
    g, kap = 2 * math.pi * g_mhz * 1e6, 2 * math.pi * kappa_mhz * 1e6
    coupling = coupling or ('inductive' if kind == 'quarter' else 'capacitive')
    loss_factor = {'capacitive': (wq / wr) ** 2, 'inductive': (wr / wq) ** 2}.get(coupling, 1.0)
    return kap * (g / (wq - wr)) ** 2 * (wq / wr) * (2 * wq / (wq + wr)) ** 2 * loss_factor


def purcell_t1_us(f_q: float, f_r: float, g_mhz: float, kappa_mhz: float, kind: str = 'quarter',
                  coupling: str | None = None) -> float | None:
    """Purcell-limited T1 (µs) through one resonator; None when there is no Purcell decay."""
    gam = purcell_gamma(f_q, f_r, g_mhz, kappa_mhz, kind, coupling)
    return 1e6 / gam if gam > 0 else None


def line_gamma(rep: dict, beta: float, r_ohm: float, t_mk: float = 0.0) -> float:
    """T1 rate (1/s, down + up) through a capacitively coupled line of impedance r_ohm."""
    w = 2 * math.pi * rep['f01_ghz'] * 1e9
    n = bose(rep['f01_ghz'], t_mk)
    return (2 * E * beta / HBAR) ** 2 * rep['n01'] ** 2 * 2 * HBAR * w * r_ohm * (1 + 2 * n)


def flux_line_gamma(rep: dict, m_ph: float, r_ohm: float = 50.0, t_mk: float = 0.0) -> float:
    """T1 rate (1/s, down + up) through a flux line's mutual inductance."""
    w = 2 * math.pi * rep['f01_ghz'] * 1e9
    n = bose(rep['f01_ghz'], t_mk)
    element = (2 * math.pi / PHI0) * rep['dphi01_ghz'] * 1e9 * H  # |<0|∂H/∂Φ|1>|, J / Wb
    return (m_ph * 1e-12 * element / HBAR) ** 2 * 2 * HBAR * w / r_ohm * (1 + 2 * n)


def flux_line_t1_us(rep: dict, m_ph: float, r_ohm: float = 50.0) -> float | None:
    """T1 (µs) the flux line allows, at zero temperature (no thermal factor); None when it does not limit T1."""
    gam = flux_line_gamma(rep, m_ph, r_ohm)
    return 1e6 / gam if gam > 0 else None


def flux_line_m_for_t1(rep: dict, t1_us: float, r_ohm: float = 50.0) -> float | None:
    """The largest M (pH) whose flux line keeps T1 above t1_us, at zero temperature (no thermal factor).

    None when the line cannot limit T1 (a zero matrix element).
    """
    rate_per_ph2 = flux_line_gamma(rep, 1.0, r_ohm)
    return math.sqrt(1e6 / t1_us / rate_per_ph2) if rate_per_ph2 > 0 else None


def qp_gamma(q: hm.Qubit, rep: dict, x_qp: float, delta_uev: float) -> float:
    """Quasiparticle decay rate (1/s) for a quasiparticle density x_qp (Catelani et al. 2011)."""
    if not x_qp:
        return 0.0
    w10 = 2 * math.pi * rep['f01_ghz'] * 1e9
    gap = delta_uev * 1e-6 * E
    if not q.squid:
        wp = 2 * math.pi * math.sqrt(8 * q.ej * q.ec) * 1e9
        return wp ** 2 / w10 * x_qp / math.pi * math.sqrt(2 * gap / (HBAR * w10))
    wp = 2 * math.pi * math.sqrt(8 * q.ej * q.ec) * 1e9
    wp0 = 2 * math.pi * math.sqrt(8 * q.ej_sum * q.ec) * 1e9
    return x_qp / (2 * math.pi) * math.sqrt(2 * gap / (HBAR * wp)) * (wp ** 2 + wp0 ** 2) / wp


# ------------------------------------------------------------------ dephasing

def one_over_f(a: float, d1: float, d2: float, t_exp_s: float, w_ir: float, w_uv: float) -> tuple[float, float]:
    """(1/Tφ² Ramsey, 1/Tφ² echo) in 1/s² for 1/f noise of amplitude a with ∂ω/∂λ = d1, ∂²ω/∂λ² = d2 (rad/s)."""
    log_term = abs(math.log(w_ir * t_exp_s))
    ramsey = (2 * a * a * d1 * d1 * log_term
              + 2 * a ** 4 * d2 * d2 * (math.log(w_uv / w_ir) ** 2 + 2 * log_term * log_term))
    echo = 2 * math.log(2) * a * a * d1 * d1
    return ramsey, echo


def thermal_photon_gamma(chi_mhz: float, kappa_mhz: float, n_th: float) -> float:
    """Γφ (1/s) from thermal photons in a resonator (χ: half the resonator's shift between ``|0>`` and ``|1>``)."""
    if not (kappa_mhz and n_th):
        return 0.0
    k = 2 * math.pi * kappa_mhz * 1e6
    c = 2 * math.pi * chi_mhz * 1e6
    z = np.sqrt((1 + 2j * c / k) ** 2 + 8j * c * n_th / k)
    return float(k / 2 * (z.real - 1))


def decay_time(rate1: float, rate_g2: float) -> float | None:
    """The 1/e time (s) of exp(-rate1 t - rate_g2 t² / 2); None when neither rate is positive."""
    if rate1 <= 0 and rate_g2 <= 0:
        return None
    if rate_g2 <= 0:
        return 1.0 / rate1
    if rate1 <= 0:
        return math.sqrt(2.0 / rate_g2)
    return (-rate1 + math.sqrt(rate1 * rate1 + 2 * rate_g2)) / rate_g2


# ------------------------------------------------------------------ the budget

def qubit_of(c: dict) -> hm.Qubit:
    """Build the circuit's qubit.

    The circuit gives ec_ghz (or c_sum_ff, the total with the junctions), ej1_ghz (or lj1_nh / ej_ghz), ej2_ghz (or
    lj2_nh; none for one junction) and flux (Φ0).

    Raises
    ------
    TransmonError
        When EC or EJ is missing or not positive.
    """
    ec = _num(c, 'ec_ghz') or (hm.ec_from_c(_num(c, 'c_sum_ff')) if _num(c, 'c_sum_ff') else None)
    ej1 = _num(c, 'ej1_ghz') or _num(c, 'ej_ghz') or (hm.ej_from_lj(_num(c, 'lj1_nh')) if _num(c, 'lj1_nh') else None)
    ej2 = _num(c, 'ej2_ghz') or (hm.ej_from_lj(_num(c, 'lj2_nh')) if _num(c, 'lj2_nh') else 0.0)
    if not (ec and ec > 0 and ej1 and ej1 > 0):
        raise TransmonError('Give EC (or CΣ) and EJ (or Lj) of the qubit')
    return hm.Qubit(ec, ej1, ej2 or 0.0, _num(c, 'flux', 0.0) if ej2 else 0.0)


def _flux_amplitude(c: dict, o: dict) -> tuple[float, str]:
    """The 1/f flux noise amplitude (µΦ0), scaled with the loop's perimeter / arm width when asked, and how."""
    amplitude = _num(o, 'a_flux_uphi0', DEFAULTS['a_flux_uphi0'])
    loop = c.get('loop') or {}
    if o.get('flux_scale_loop') and loop.get('perimeter_um') and loop.get('arm_um'):
        perimeter_ref, arm_ref, amplitude_ref = FLUX_REF
        amplitude = amplitude_ref * math.sqrt((loop['perimeter_um'] / loop['arm_um']) / (perimeter_ref / arm_ref))
        return amplitude, f'scaled with the loop: perimeter {loop["perimeter_um"]:.3g} µm, arms {loop["arm_um"]:.3g} µm'
    return amplitude, 'as given'


def _one_over_f_channel(name: str, ramsey: float, echo: float, detail: dict) -> dict:
    """A 1/f dephasing channel of the budget."""
    return {'name': name, 'kind': '1/f', 'gauss': ramsey, 'gauss_echo': echo,
            't_us': 1e6 / math.sqrt(ramsey) if ramsey > 0 else None,
            't_echo_us': 1e6 / math.sqrt(echo) if echo > 0 else None,
            'detail': detail}


def _resonator_channels(circuit: dict, q: hm.Qubit, rep: dict, o: dict, add_t1, t1: list, tphi: list) -> None:
    """Add each resonator's Purcell channel to T1 and its thermal-photon channel to the dephasing."""
    from backend.services.transmon import targets

    f_q = rep['f01_ghz']
    for i, r in enumerate(circuit.get('resonators') or []):
        f_r = _num(r, 'f_ghz')
        if not f_r:
            continue
        kind = 'half' if r.get('kind') == 'half' else 'quarter'
        z0 = _num(r, 'z0', targets.Z0_DEFAULT)
        g = _num(r, 'g_mhz')
        if g is None and _num(r, 'beta') is not None:
            g = targets.g_from_beta(_num(r, 'beta'), rep['n01'], f_r, z0, kind)
        if not g:
            continue
        kappa = _num(r, 'kappa_mhz')
        name = r.get('name') or f'resonator {i + 1}'
        levels = targets.dressed(q, f_r, g)
        detail = {'g_mhz': g, 'chi_mhz': levels['chi_mhz'], 'f_r_ghz': f_r, 'kappa_mhz': kappa}
        if not kappa:
            t1.append({'name': f'Purcell: {name}', 'kind': 'purcell', 'gamma': 0.0, 't_us': None,
                       'detail': {**detail, 'note': 'give κ for the Purcell and photon-noise terms'}})
            continue
        add_t1(f'Purcell: {name}', 'purcell', purcell_gamma(f_q, f_r, g, kappa, kind, r.get('coupling')), detail)
        photon_t_mk = _num(r, 't_mk', o['resonator_t_mk'])
        n_th = _num(r, 'n_th', bose(f_r, photon_t_mk))
        rate = thermal_photon_gamma(levels['chi_mhz'], kappa, n_th)
        tphi.append({'name': f'Thermal photons: {name}', 'kind': 'white', 'gamma': rate,
                     't_us': _time_us(rate), 'detail': {**detail, 'n_th': n_th}})


def _dielectric_rows(circuit: dict, o: dict) -> list[dict]:
    """The surfaces with a participation, then each substrate (with the default loss tangent unless given)."""
    participation = circuit.get('participation') or {}
    rows = [x for x in participation.get('interfaces') or [] if x.get('p')]
    substrate_tan = _num(o, 'substrate_tan_delta')
    substrates = participation.get('substrate') or []
    for substrate in substrates:
        face = f' {substrate.get("face")}' if len(participation.get('substrate')) > 1 else ''
        rows.append({'name': f'substrate{face}', 'p': substrate.get('p'),
                     'tan_delta': substrate.get('tan_delta', substrate_tan)})
    return rows


def _dephasing_one_over_f(circuit: dict, q: hm.Qubit, rep: dict, o: dict, tphi: list) -> None:
    """Add the 1/f flux, charge and critical-current channels."""
    f_q = rep['f01_ghz']
    t_exp = _num(o, 't_exp_us') * 1e-6
    w_ir = 2 * math.pi * _num(o, 'f_ir_hz')
    w_uv = 2 * math.pi * _num(o, 'f_uv_ghz') * 1e9
    if q.squid:
        amplitude, how = _flux_amplitude(circuit, o)
        d1 = 2 * math.pi * rep['df01_dphi_ghz'] * 1e9
        d2 = 2 * math.pi * rep['d2f01_dphi2_ghz'] * 1e9
        ramsey, echo = one_over_f(amplitude * 1e-6, d1, d2, t_exp, w_ir, w_uv)
        tphi.append(_one_over_f_channel('1/f flux noise', ramsey, echo,
                                        {'a_uphi0': amplitude, 'amplitude': how, 'df_dphi_ghz': rep['df01_dphi_ghz'],
                                         'd2f_dphi2_ghz': rep['d2f01_dphi2_ghz']}))
    a_charge = _num(o, 'a_charge_e')
    if a_charge:
        d1 = 2 * math.pi * math.pi * rep['dispersion01_ghz'] * 1e9
        ramsey, echo = one_over_f(a_charge, d1, 0.0, t_exp, w_ir, w_uv)
        tphi.append(_one_over_f_channel('1/f charge noise', ramsey, echo,
                                        {'a_e': a_charge, 'dispersion01_hz': rep['dispersion01_ghz'] * 1e9}))
    a_ic = _num(o, 'a_ic')
    if a_ic:
        ramsey = echo = 0.0
        junctions = (1, 2) if q.squid else (1,)
        for which in junctions:
            ej1 = q.ej1 * (1 + _IC_STEP) if which == 1 else q.ej1
            ej2 = q.ej2 * (1 + _IC_STEP) if which == 2 else q.ej2
            shifted = hm.Qubit(q.ec, ej1, ej2, q.flux)
            d1 = 2 * math.pi * (shifted.f01() - f_q) / _IC_STEP * 1e9
            ramsey_j, echo_j = one_over_f(a_ic, d1, 0.0, t_exp, w_ir, w_uv)
            ramsey += ramsey_j
            echo += echo_j
        tphi.append(_one_over_f_channel('1/f critical-current noise', ramsey, echo, {'a_ic': a_ic}))


@blas.one_thread  # many small dense solves: one BLAS thread (services/blas.py)
def budget(circuit: dict, opts: dict | None = None, rep: dict | None = None) -> dict:
    """Compute the T1 and T2 budget of a transmon circuit.

    Parameters
    ----------
    circuit : dict
        The qubit (`qubit_of`), resonators [{name, f_ghz, kind, z0, beta | g_mhz, kappa_mhz, coupling}], lines
        [{name, beta, r_ohm}] (capacitive), flux_line {m_ph, r_ohm}, participation {interfaces [{name, p, tan_delta}],
        substrate [{p, tan_delta?}]}, q_other, loop {perimeter_um, arm_um}.
    opts : dict, optional
        Overrides of DEFAULTS.
    rep : dict, optional
        The qubit's report, when already computed.

    Returns
    -------
    dict
        {qubit (its report), t1: [channels], t1_us, tphi: [channels], t2_ramsey_us, t2_echo_us, t2_limit_us (2 T1),
        opts}. Each channel is {name, kind, gamma (1/s) or gauss (1/s²), t_us, detail}.
    """
    o = {**DEFAULTS, **{k: v for k, v in (opts or {}).items() if v not in (None, '')}}
    q = qubit_of(circuit)
    rep = rep or q.report()
    w_q = 2 * math.pi * rep['f01_ghz'] * 1e9
    t_mk = _num(o, 'temperature_mk')
    t1, tphi = [], []

    def add_t1(name, kind, gam, detail):
        t1.append({'name': name, 'kind': kind, 'gamma': gam, 't_us': _time_us(gam), 'detail': detail})

    _resonator_channels(circuit, q, rep, o, add_t1, t1, tphi)

    for i, line in enumerate(circuit.get('lines') or []):
        beta = _num(line, 'beta')
        if not beta:
            continue
        r_ohm = _num(line, 'r_ohm', _DEFAULT_LINE_OHM)
        add_t1(f'Line: {line.get("name") or i + 1}', 'line', line_gamma(rep, beta, r_ohm, t_mk),
               {'beta': beta, 'r_ohm': r_ohm})

    flux_line = circuit.get('flux_line') or {}
    if q.squid and _num(flux_line, 'm_ph'):
        r_ohm = _num(flux_line, 'r_ohm', _DEFAULT_LINE_OHM)
        add_t1('Flux line (M)', 'flux_line', flux_line_gamma(rep, _num(flux_line, 'm_ph'), r_ohm, t_mk),
               {'m_ph': _num(flux_line, 'm_ph'), 'r_ohm': r_ohm})

    for row in _dielectric_rows(circuit, o):
        tan_delta = float(row.get('tan_delta') or 0.0)
        loss = float(row['p']) * tan_delta
        name = row['name'].upper() if len(row['name']) == 2 else row['name']
        add_t1(f'Dielectric: {name}', 'dielectric', w_q * loss,
               {'p': float(row['p']), 'tan_delta': tan_delta, 'q': 1 / loss if loss else None})

    x_qp = _num(o, 'x_qp')
    if x_qp:
        add_t1('Quasiparticles', 'qp', qp_gamma(q, rep, x_qp, _num(o, 'delta_uev')), {'x_qp': x_qp})
    q_other = _num(circuit, 'q_other')
    if q_other:
        add_t1('Other (Q)', 'other', w_q / q_other, {'q': q_other})

    _dephasing_one_over_f(circuit, q, rep, o, tphi)

    gamma1 = sum(c['gamma'] for c in t1)
    white = sum(c.get('gamma', 0.0) for c in tphi if c['kind'] == 'white')
    gauss = sum(c.get('gauss', 0.0) for c in tphi if c['kind'] == '1/f')
    gauss_echo = sum(c.get('gauss_echo', 0.0) for c in tphi if c['kind'] == '1/f')
    t2_ramsey = decay_time(gamma1 / 2 + white, gauss)
    t2_echo = decay_time(gamma1 / 2 + white, gauss_echo)
    for c in t1:
        c['share'] = c['gamma'] / gamma1 if gamma1 > 0 else None
    return {
        'qubit': rep, 't1': t1, 't1_us': _time_us(gamma1), 'tphi': tphi,
        't2_ramsey_us': t2_ramsey * 1e6 if t2_ramsey else None, 't2_echo_us': t2_echo * 1e6 if t2_echo else None,
        't2_limit_us': 2e6 / gamma1 if gamma1 > 0 else None, 'opts': o,
    }


@blas.one_thread  # many small dense solves: one BLAS thread (services/blas.py)
def sweep(circuit: dict, opts: dict | None = None, points: int = 41) -> list[dict]:
    """Return the budget's totals over the SQUID's flux, 0 .. 1/2 Φ0 (nothing for one junction)."""
    q = qubit_of(circuit)
    if not q.squid:
        return []
    totals = []
    for flux in np.linspace(0.0, 0.5, points):
        at_flux = {**circuit, 'flux': float(flux)}
        try:
            b = budget(at_flux, opts)
        except (TransmonError, ValueError, ZeroDivisionError):
            continue
        totals.append({'flux': float(flux), 'f01_ghz': b['qubit']['f01_ghz'], 't1_us': b['t1_us'],
                       't2_ramsey_us': b['t2_ramsey_us'], 't2_echo_us': b['t2_echo_us'],
                       'by_kind': {k: _kind_t(b, k) for k in ('purcell', 'line', 'flux_line', 'dielectric', 'qp')},
                       'tphi_flux_us': next((x['t_us'] for x in b['tphi'] if x['name'] == '1/f flux noise'), None)})
    return totals


def _kind_t(b: dict, kind: str) -> float | None:
    """The T1 (µs) of all channels of one kind together."""
    rate = sum(c['gamma'] for c in b['t1'] if c['kind'] == kind)
    return 1e6 / rate if rate > 0 else None
