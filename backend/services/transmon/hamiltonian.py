"""The charge-basis transmon: one junction, or a SQUID of two junctions (any asymmetry) threaded by an external flux.

    H = 4 EC (n - ng)² - EJ1 cos(φ + x1 φe) - EJ2 cos(φ - x2 φe),     φe = 2π Φ / Φ0,  x1 + x2 = 1

in the charge basis n = -ncut .. ncut.

The external flux is split between the junctions in the irrotational gauge (You, Sauls & Koch, PRB 99, 174512
(2019)): x1 = C2 / (C1 + C2) and x2 = C1 / (C1 + C2), so a changing flux does not drive the island's charge. Junction
capacitances go with their areas, which go with EJ, so x1 = EJ2 / EJΣ and x2 = EJ1 / EJΣ.

The spectrum depends on the flux only through EJ(Φ) = EJΣ ``|cos πΦ/Φ0|`` sqrt(1 + d² tan² πΦ/Φ0), with
d = (EJ1 - EJ2) / EJΣ (Koch et al., PRA 76, 042319 (2007), eq. 2.15). The gauge matters for the matrix element of
∂H/∂Φ, which sets the decay through a flux line.

Energies are frequencies in GHz (E / h). Phases are in radians and fluxes in Φ0.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.optimize import brentq

H = 6.62607015e-34
HBAR = H / (2 * math.pi)
E = 1.602176634e-19
PHI0 = H / (2 * E)  # Wb
KB = 1.380649e-23
NCUT = 30  # charge states -NCUT .. NCUT: converged to 1e-10 relative for EJ/EC up to ~1000
DELTA_AL_UEV = 180.0  # aluminum film gap (Tc ~ 1.2 K)

_ZERO_ELEMENT_TOL = 1e-12  # a flux matrix element below this times EJΣ is round-off of an exact zero
_SQUID_EJ_MIN = 1e-9  # a SQUID whose relative EJ at the flux is below this has none


class TransmonError(ValueError):
    """The transmon parameters are invalid or have no solution."""


# ------------------------------------------------------------------ conversions

def ec_from_c(c_ff: float) -> float:
    """EC / h in GHz for a total capacitance in fF: e² / 2C."""
    return E * E / (2 * c_ff * 1e-15) / H / 1e9


def c_from_ec(ec_ghz: float) -> float:
    """CΣ in fF for EC / h in GHz."""
    return E * E / (2 * ec_ghz * 1e9 * H) * 1e15


def lj_from_ej(ej_ghz: float) -> float:
    """Josephson inductance in nH, (Φ0 / 2π)² / EJ."""
    return (PHI0 / (2 * math.pi)) ** 2 / (ej_ghz * 1e9 * H) * 1e9


def ej_from_lj(lj_nh: float) -> float:
    """EJ / h in GHz for a Josephson inductance in nH."""
    return (PHI0 / (2 * math.pi)) ** 2 / (lj_nh * 1e-9) / H / 1e9


def ic_from_ej(ej_ghz: float) -> float:
    """Critical current in nA, 2π EJ / Φ0."""
    return 2 * math.pi * ej_ghz * 1e9 * H / PHI0 * 1e9


def ej_from_ic(ic_na: float) -> float:
    """EJ / h in GHz for a critical current in nA."""
    return ic_na * 1e-9 * PHI0 / (2 * math.pi) / H / 1e9


def rn_from_ic(ic_na: float, delta_uev: float = DELTA_AL_UEV) -> float:
    """Normal-state resistance in ohm from Ambegaokar-Baratoff at T = 0: Ic Rn = π Δ / 2e."""
    return math.pi * delta_uev * 1e-6 / 2 / (ic_na * 1e-9)


# ------------------------------------------------------------------ the Hamiltonian

def ej_eff(ej_sum: float, d: float, flux: float) -> float:
    """EJ(Φ) of a SQUID in GHz, for the flux in Φ0."""
    c = math.cos(math.pi * flux)
    s = math.sin(math.pi * flux)
    return ej_sum * math.sqrt(c * c + d * d * s * s)


def split(ej1: float, ej2: float) -> tuple[float, float]:
    """(x1, x2): the share of the external phase on each junction (irrotational, C ∝ EJ)."""
    total = ej1 + ej2
    if total <= 0:
        raise TransmonError('EJ must be positive')
    return ej2 / total, ej1 / total


GAUGES = ('irrotational', 'symmetric')


def hamiltonian(ec: float, ej1: float, ej2: float = 0.0, flux: float = 0.0, ng: float = 0.0, ncut: int = NCUT,
                gauge: str = 'irrotational'):
    """Build the Hamiltonian and its operators in the charge basis.

    Parameters
    ----------
    ec, ej1, ej2 : float
        Charging and Josephson energies, GHz. ej2 = 0 for a single junction.
    flux : float
        External flux, Φ0.
    ng : float
        Offset charge, in units of 2e.
    ncut : int
        Charge states -ncut .. ncut.
    gauge : str
        'irrotational', or 'symmetric' for half the external phase on each junction (Koch et al. 2007's choice; the
        spectrum is the same, ∂H/∂φe is not).

    Returns
    -------
    tuple of ndarray
        (H, n, dH/dφe) as complex matrices, GHz. dH/dφe is per radian of external phase.
    """
    n = np.arange(-ncut, ncut + 1, dtype=float)
    dim = len(n)
    if ej2 <= 0:
        x1, x2 = 0.0, 0.0
    elif gauge == 'symmetric':
        x1, x2 = 0.5, 0.5
    else:
        x1, x2 = split(ej1, ej2)
    phase_ext = 2 * math.pi * flux
    # cos(φ + θ) = (e^{iθ} e^{iφ} + h.c.) / 2, with e^{iφ}|n> = |n + 1>
    raise_n = np.eye(dim, k=-1)  # |n+1><n|
    ham = np.diag(4 * ec * (n - ng) ** 2).astype(complex)
    dham = np.zeros((dim, dim), dtype=complex)
    for ej, theta, dtheta in ((ej1, x1 * phase_ext, x1), (ej2, -x2 * phase_ext, -x2)):
        if ej <= 0:
            continue
        ham -= ej / 2 * (np.exp(1j * theta) * raise_n + np.exp(-1j * theta) * raise_n.T)
        # d/dφe [-EJ cos(φ + θ)] = EJ sin(φ + θ) dθ/dφe, with sin(φ + θ) = (e^{iθ} e^{iφ} - h.c.) / 2i
        dham += ej * dtheta * (np.exp(1j * theta) * raise_n - np.exp(-1j * theta) * raise_n.T) / 2j
    return ham, np.diag(n).astype(complex), dham


def levels(ec: float, ej1: float, ej2: float = 0.0, flux: float = 0.0, ng: float = 0.0, k: int = 4,
           ncut: int = NCUT):
    """Return the lowest k energies (GHz, ground at 0) and their eigenvectors."""
    ham, _, _ = hamiltonian(ec, ej1, ej2, flux, ng, ncut)
    w, v = np.linalg.eigh(ham)
    return w[:k] - w[0], v[:, :k]


@dataclass
class Qubit:
    """A transmon: EC, the junction EJ1 (and EJ2 for a SQUID; 0 for one junction), at a flux (Φ0)."""
    ec: float
    ej1: float
    ej2: float = 0.0
    flux: float = 0.0
    gauge: str = 'irrotational'

    @property
    def squid(self) -> bool:
        return self.ej2 > 0

    @property
    def ej_sum(self) -> float:
        return self.ej1 + self.ej2

    @property
    def d(self) -> float:
        """The SQUID's asymmetry (EJ1 - EJ2) / EJΣ; 1 for a single junction."""
        return (self.ej1 - self.ej2) / self.ej_sum if self.squid else 1.0

    @property
    def ej(self) -> float:
        """EJ at the flux."""
        return ej_eff(self.ej_sum, self.d, self.flux) if self.squid else self.ej1

    def at(self, flux: float) -> 'Qubit':
        """The same qubit at another flux."""
        return Qubit(self.ec, self.ej1, self.ej2, flux, self.gauge)

    def f01(self, flux: float | None = None, ng: float = 0.0) -> float:
        """The 0-1 frequency (GHz) at the qubit's flux, or at `flux` when given."""
        w, _ = levels(self.ec, self.ej1, self.ej2, self.flux if flux is None else flux, ng, 2)
        return float(w[1])

    def derivs(self, h: float = 1e-4) -> tuple[float, float]:
        """∂f01/∂Φ (GHz / Φ0) and ∂²f01/∂Φ² (GHz / Φ0²) at the flux, by central differences of f01 at flux ± h."""
        if not self.squid:
            return 0.0, 0.0
        f0, fp, fm = self.f01(), self.f01(self.flux + h), self.f01(self.flux - h)
        return (fp - fm) / (2 * h), (fp - 2 * f0 + fm) / (h * h)

    def report(self) -> dict:
        """Compute f01, f12, α, the charge and flux matrix elements, the charge dispersion and the flux slopes.

        Returns
        -------
        dict
            Energies in GHz. dphi01_ghz is ``|<0|∂H/∂φe|1>|`` / h per radian, df01_dphi_ghz and d2f01_dphi2_ghz are per Φ0
            and Φ0², dispersion_ghz is the peak-to-peak band of levels 0, 1 and 2 over ng, and dispersion01_ghz is the
            0-1 frequency's own band over ng.
        """
        ham, nop, dham = hamiltonian(self.ec, self.ej1, self.ej2, self.flux, gauge=self.gauge)
        w, v = np.linalg.eigh(ham)
        w = w - w[0]
        n01 = abs(v[:, 0].conj() @ nop @ v[:, 1])
        n12 = abs(v[:, 1].conj() @ nop @ v[:, 2])
        dphi01 = abs(v[:, 0].conj() @ dham @ v[:, 1])
        if dphi01 < _ZERO_ELEMENT_TOL * self.ej_sum:
            # Round-off of an element that is exactly zero (a sweet spot in the irrotational gauge).
            dphi01 = 0.0
        dphi00 = (v[:, 0].conj() @ dham @ v[:, 0]).real
        dphi11 = (v[:, 1].conj() @ dham @ v[:, 1]).real
        # Charge dispersion: each level's band from ng = 0 to ng = 1/2, in absolute energies.
        at_ng0 = np.linalg.eigvalsh(ham)[:3]
        at_ng_half = np.linalg.eigvalsh(hamiltonian(self.ec, self.ej1, self.ej2, self.flux, 0.5)[0])[:3]
        bands = [abs(float(a - b)) for a, b in zip(at_ng0, at_ng_half)]
        d1, d2 = self.derivs()
        return {
            'ec_ghz': self.ec, 'ej_ghz': self.ej, 'ej1_ghz': self.ej1, 'ej2_ghz': self.ej2, 'ej_ec': self.ej / self.ec,
            'flux': self.flux, 'squid': self.squid, 'd': self.d if self.squid else None,
            'f01_ghz': float(w[1]), 'f12_ghz': float(w[2] - w[1]), 'alpha_ghz': float(w[2] - 2 * w[1]),
            'f02_ghz': float(w[2]),
            'n01': float(n01), 'n12': float(n12),
            'dphi01_ghz': float(dphi01),
            'df01_dphi_ghz': d1, 'd2f01_dphi2_ghz': d2,
            'dispersion_ghz': bands,
            # The levels' bands alternate in sign, so this is about |ε1| + |ε0|.
            'dispersion01_ghz': abs(float((at_ng0[1] - at_ng0[0]) - (at_ng_half[1] - at_ng_half[0]))),
            'diag_dphi_ghz': float(dphi11 - dphi00),
        }


# ------------------------------------------------------------------ from targets

def _scaled(r: float) -> tuple[float, float]:
    """(f01 / EC, α / EC) of a single junction with EJ / EC = r (the spectrum scales with EC)."""
    w, _ = levels(1.0, r, 0.0, 0.0, 0.0, 3)
    return float(w[1]), float(w[2] - 2 * w[1])


R_RANGE = (1.0, 2000.0)
_R_SCAN_POINTS = 120  # log-spaced EJ/EC values scanned for a sign change before root finding


def _solve_r(fun, target: float, what: str) -> float:
    """Find r in R_RANGE with fun(r) = target (fun monotonic there)."""
    ratios = np.geomspace(*R_RANGE, _R_SCAN_POINTS)
    residuals = np.array([fun(r) - target for r in ratios])
    for i in range(len(ratios) - 1):
        if residuals[i] == 0:
            return float(ratios[i])
        if residuals[i] * residuals[i + 1] < 0:
            return float(brentq(lambda r: fun(r) - target, ratios[i], ratios[i + 1], xtol=1e-10, rtol=1e-12))
    raise TransmonError(f'No transmon with EJ/EC in {R_RANGE[0]:g}-{R_RANGE[1]:g} has that {what}')


GIVEN = ('f01_ghz', 'alpha_ghz', 'ej_ghz', 'ec_ghz', 'ej_ec')


def _given_numbers(given: dict) -> dict:
    """The GIVEN keys that have a value, as floats, checked to be exactly two and of the right sign."""
    numbers = {}
    for key, value in given.items():
        if key in GIVEN and value not in (None, ''):
            try:
                numbers[key] = float(value)
            except (TypeError, ValueError):
                raise TransmonError(f'{key}: not a number') from None
    if len(numbers) != 2:
        raise TransmonError('Give exactly two of f01, α, EJ, EC and EJ/EC')
    for key, value in numbers.items():
        if key != 'alpha_ghz' and not value > 0:
            raise TransmonError(f'{key} must be positive')
    if 'alpha_ghz' in numbers and not numbers['alpha_ghz'] < 0:
        raise TransmonError('α (anharmonicity) of a transmon is negative')
    return numbers


def solve_ej_ec(**given) -> tuple[float, float]:
    """Find (EJ, EC) in GHz from any two of f01_ghz, alpha_ghz (negative), ej_ghz, ec_ghz and ej_ec.

    This is for a single junction, or a SQUID at its operating flux, where EJ is the SQUID's EJ at that flux.

    Raises
    ------
    TransmonError
        When not exactly two values are given, a value has the wrong sign, or no EJ/EC in R_RANGE fits.
    """
    numbers = _given_numbers(given)
    f, a, ej, ec, r = (numbers.get(k) for k in GIVEN)
    if ej is not None and ec is not None:
        return ej, ec
    if r is None:
        if ec is not None:
            if f is not None:
                r = _solve_r(lambda x: _scaled(x)[0], f / ec, 'f01 / EC')
            else:
                r = _solve_r(lambda x: _scaled(x)[1], a / ec, 'α / EC')
        elif ej is not None:
            if f is not None:
                r = _solve_r(lambda x: _scaled(x)[0] / x, f / ej, 'f01 / EJ')
            else:
                r = _solve_r(lambda x: _scaled(x)[1] / x, a / ej, 'α / EJ')
        else:
            r = _solve_r(lambda x: _scaled(x)[1] / _scaled(x)[0], a / f, 'α / f01')
    if ec is None:
        if ej is not None:
            ec = ej / r
        elif f is not None:
            ec = f / _scaled(r)[0]
        else:
            ec = a / _scaled(r)[1]
    return r * ec, ec


def squid_junctions(ej_at_flux: float, d: float, flux: float) -> tuple[float, float]:
    """(EJ1, EJ2) of a SQUID with asymmetry d = (EJ1 - EJ2) / EJΣ that has EJ = ej_at_flux at the flux (Φ0)."""
    if not 0 <= d < 1:
        raise TransmonError('The asymmetry d = (EJ1 - EJ2) / (EJ1 + EJ2) must be in [0, 1)')
    relative = ej_eff(1.0, d, flux)
    if relative < _SQUID_EJ_MIN:
        raise TransmonError('A symmetric SQUID has no EJ at half a flux quantum')
    total = ej_at_flux / relative
    return total * (1 + d) / 2, total * (1 - d) / 2
