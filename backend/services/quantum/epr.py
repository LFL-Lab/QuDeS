"""Energy-participation quantization of an eigenmode solve (Minev et al., npj Quantum Inf. 7, 131 (2021)).

An eigenmode solve with the junctions as linear inductors Lj gives each mode's frequency f_m and Q, and each junction's
share p_mj of the mode's inductive energy with its sign s_mj, the direction of the junction's current in the mode. The
zero-point phase across junction j in mode m and the Hamiltonian are then::

    E_J = (ħ/2e)² / Lj,     φ_mj = s_mj sqrt(p_mj h f_m / (2 E_J))
    H = Σ_m h f_m a_m⁺a_m - Σ_j E_J [cos φ_j + φ_j²/2 - 1],    φ_j = Σ_m φ_mj (a_m + a_m⁺)

H is diagonalized with the full cosine in a truncated Fock space by ``lom.quantize``, as in the LOM and Black-box
modules. That gives the dressed 0->1 frequencies, the anharmonicities and the cross-Kerr shifts (qubit-resonator χ and
qubit-qubit ZZ). The first-order values α_m = -Σ_j E_J φ_mj⁴ / 2 and χ_mn = -Σ_j E_J φ_mj² φ_nj² are given beside them.
Each mode's Q gives its linewidth κ = 2π f / Q and T1 = 1 / κ, from whatever loss the solve had: ports, lossy
dielectrics or an absorbing wall.

There are two sources. A Palace eigenmode run gives results.json with Palace's own signed p_mj, from the junctions'
lumped-port energies. An HFSS eigenmode gives the participations ``epr_aedt.py`` read with pyEPR, saved as
``<design>_<setup>_epr.json``. HFSS's p_mj comes from the field and the current across the junction sheet. As in pyEPR,
each mode's p can be renormalized so that the junctions together hold the inductive energy the field is missing,
(U_E - U_H) / U_E.
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np

from backend.services import lom
from backend.services.quantum import sources

H_PLANCK, HBAR, E_CHARGE = lom.H_PLANCK, lom.HBAR, lom.E_CHARGE
PHI0_RED = lom.PHI0_RED
MAX_QUANTIZED = 6  # modes put in the Fock-space Hamiltonian
QUBIT_P = 0.5  # a mode with more than this junction participation is the junction's qubit
RENORM_MIN_P = 0.01  # a mode's junctions renormalized only when they hold at least this much of its energy
RENORM_P = 0.15  # ... and then only the p_mj above this (pyEPR's renorm_pj = 2)

_MAX_TOTAL_P = 1.02  # junction participations summing above this flag an unconverged solve
_MIN_ENERGY_GAP = -0.02  # (U_E - U_H)/U_E below this flags an unconverged solve


class EprError(ValueError):
    """An eigenmode result that cannot be read or quantized."""


# ------------------------------------------------------------------ sources

def _lj(text, name: str) -> float:
    """A junction's Lj in H from a value such as '10nH' (nH by default)."""
    try:
        value = lom.quantity(text, 'H', 'n')
    except lom.LomError as exc:
        raise EprError(f'Junction {name}: {exc}') from exc
    if not value or value <= 0:
        raise EprError(f'Junction {name} has no Lj.')
    return value


def _junction_tags(folder: Path) -> dict[str, dict]:
    """The junction entries of a Palace run's mesh_tags.json, by name (empty when the file is missing or bad)."""
    try:
        tags = json.loads((folder / 'mesh_tags.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        tags = {}
    junctions = {}
    for value in tags.values():
        if not (isinstance(value, list) and len(value) > 2 and isinstance(value[2], dict)):
            continue
        if value[2].get('kind') == 'junction':
            junctions[value[2]['name']] = value[2]
    return junctions


def load_palace(folder: Path) -> dict:
    """Read a Palace eigenmode run's modes, junctions and signed participations, in the shape ``load`` returns.

    Raises
    ------
    EprError
        If the run is not an eigenmode one, or a junction has no Lj.
    """
    res = json.loads((folder / 'results.json').read_text(encoding='utf-8'))
    if res.get('kind') != 'eigenmode':
        raise EprError(f'{folder} is a Palace {res.get("kind") or "electrostatic"} run, not an eigenmode one.')
    modes = res.get('modes') or []
    part = res.get('participation') or {}
    info = _junction_tags(folder)
    junctions, p, warn = [], [], []
    for junction in res.get('junctions') or []:
        name = junction['name']
        if name not in part:
            warn.append(f'Palace wrote no participation for junction {name}.')
            continue
        cj = info.get(name, {}).get('cj')
        junctions.append({'name': name, 'key': junction.get('key'),
                          'lj_h': _lj(junction.get('lj') or info.get(name, {}).get('lj'), name),
                          'cj_f': lom.quantity(cj, 'F', 'f') if cj else 0.0})
        p.append([float(v) for v in part[name]][:len(modes)])
    pm = np.array(p, float).T if p else np.zeros((len(modes), 0))  # (modes, junctions)
    return {
        'path': str(folder), 'engine': 'palace', 'label': f'{sources._palace_label(folder)} (Palace eigenmode)',
        'modes': [{'f_ghz': float(m['f_ghz']), 'q': m.get('q')} for m in modes],
        'junctions': junctions,
        'p': np.abs(pm).tolist(),
        # Palace's p carries the sign of the junction's current against its direction: that is s_mj
        's': np.where(pm < 0, -1.0, 1.0).tolist(),
        'energy': None, 'warnings': warn,
    }


def load_saved(path: Path) -> dict:
    """Read an EPR file the app saved from an HFSS eigenmode (see ``epr_aedt.run``)."""
    data = json.loads(path.read_text(encoding='utf-8'))
    if data.get('format') != 'qudes-epr':
        raise EprError(f'{path.name} is not an EPR file written by this app.')
    project = Path(data.get('project') or path).stem
    data = {**data, 'path': str(path), 'engine': 'ansys',
            'label': f"{data.get('design')} / {data.get('setup')} (HFSS eigenmode, {project})"}
    data.setdefault('warnings', [])
    return data


def load(path: str) -> dict:
    """Read an eigenmode result: a Palace run folder or a saved ``*_epr.json`` file.

    Returns
    -------
    dict
        ``path``, ``engine``, ``label``, ``modes`` (``[{f_ghz, q, ...}]``), ``junctions`` (``[{name, lj_h, cj_f}]``),
        ``p`` and ``s`` indexed [mode][junction], ``energy`` (``[{u_e, u_h}]`` or None) and ``warnings``.

    Raises
    ------
    EprError
        If no eigenmode result is found at ``path``.
    """
    given = Path(str(path or '').strip().strip('"')).expanduser()
    if given.is_file() and given.name.lower().endswith(sources.EPR_SUFFIX):
        return load_saved(given)
    folder = given.parent if given.is_file() else given
    for candidate in (folder / 'results', folder):
        if (candidate / 'results.json').is_file():
            return load_palace(candidate)
    raise EprError(f'No eigenmode result at {given}: a Palace eigenmode run folder or a *{sources.EPR_SUFFIX} file '
                   '(read from an AEDT project).')


def public(data: dict) -> dict:
    """What the page shows of a source before it is analyzed."""
    return {k: data.get(k) for k in ('path', 'engine', 'label', 'modes', 'junctions', 'p', 's', 'energy', 'warnings',
                                     'project', 'design', 'setup', 'variation')}


# ------------------------------------------------------------------ analysis

def renormalized(p: np.ndarray, energy: list[dict] | None) -> tuple[np.ndarray, list[float | None]]:
    """pyEPR's renormalization of the participations (its default, renorm_pj = 2).

    A mode's total energy U is taken as the mean of its capacitive U_E and its inductive U_H + Σ_j U_J, with
    U_J = p_mj U_E. The junctions' share of it is ``|U - U_H|`` / U, and each p_mj above ``RENORM_P`` is scaled by that
    share over Σ_j p_mj. A mode whose junctions hold less than ``RENORM_MIN_P`` keeps its p.

    Returns
    -------
    tuple
        The renormalized p and each mode's scale factor (None where not renormalized).
    """
    scaled = p.copy()
    factors: list[float | None] = [None] * p.shape[0]
    if not energy:
        return scaled, factors
    for m, mode_energy in enumerate(energy[:p.shape[0]]):
        ue, uh = (mode_energy or {}).get('u_e'), (mode_energy or {}).get('u_h')
        total = float(p[m].sum())
        if not ue or uh is None or total < RENORM_MIN_P:
            continue
        ue, uh = float(ue), float(uh)
        u = (ue + uh + total * ue) / 2
        factors[m] = abs(u - uh) / u / total
        scaled[m] = np.where(p[m] > RENORM_P, p[m] * factors[m], p[m])
    return scaled, factors


def _convergence_warnings(data: dict, pick: list[int], p: np.ndarray, n_modes: int, warn: list[str]) -> None:
    """Warn about modes whose participations or field energies say the solve is not converged."""
    for k, m in enumerate(pick):
        total = float(p[k].sum())
        if total > _MAX_TOTAL_P:
            warn.append(f'Mode {m + 1}: the junctions hold {total:.3g} of its inductive energy (> 1) - the solve is '
                        'not converged or the participations are off.')
        energy = None
        if data.get('energy'):
            energy = (data.get('energy') or [None] * n_modes)[m]
        if energy and energy.get('u_e') and energy.get('u_h') is not None:
            gap = (energy['u_e'] - energy['u_h']) / energy['u_e']
            if gap < _MIN_ENERGY_GAP:
                warn.append(f'Mode {m + 1}: more magnetic than electric energy in the field ((U_E - U_H)/U_E = '
                            f'{gap:.3g}) - not converged.')


def _positive_q(q) -> float | None:
    """A mode's Q as a float, or None when it is missing, not finite or not positive."""
    if q in (None, ''):
        return None
    if not math.isfinite(float(q)) or not float(q) > 0:
        return None
    return float(q)


def _mode_row(source: dict, mode: int, f_ghz: float, p_mode, s_mode, phi_mode, ej, juncs: list[dict],
              factor) -> dict:
    """One mode as the API reports it: linear frequency, kind, Q, κ, T1, participations and first-order α."""
    q = _positive_q(source.get('q'))
    kappa = 2 * math.pi * f_ghz * 1e9 / q if q else None  # rad/s
    if len(p_mode):
        pmax = float(p_mode.max())
        best_junction = int(np.argmax(p_mode))
    else:
        pmax = 0.0
        best_junction = 0
    is_qubit = pmax > QUBIT_P
    return {
        'mode': mode + 1, 'f_ghz': float(f_ghz),
        'kind': 'qubit' if is_qubit else 'resonator',
        'junction': juncs[best_junction]['name'] if is_qubit else None,
        'q': q, 'kappa_mhz': kappa / (2 * math.pi) / 1e6 if kappa else None,
        't1_us': 1e6 / kappa if kappa else None,
        'q_coupling': source.get('q_coupling'),
        'participation': [float(v) for v in p_mode], 'sign': [int(v) for v in s_mode],
        'phi_zpf': [float(v) for v in phi_mode],
        'renorm': factor,
        'alpha1_mhz': float(-np.sum(ej * phi_mode ** 4) / 2 * 1e3),
    }


def _quantize(f, phi, ej, p, quant: list[int], n_junctions: int, rows: list[dict], chi: list[list], fock: dict | None,
              warn: list[str]):
    """Diagonalize the ``quant`` modes and write the dressed results into ``rows`` and ``chi``.

    Returns the Hilbert-space dimension, or None when ``lom.quantize`` fails (its message goes into ``warn``).
    """
    fock = fock or {}
    try:
        qz = lom.quantize([f[k] for k in quant], np.array([[phi[k, j] for k in quant] for j in range(n_junctions)]),
                          list(ej), [float(p[k].max()) for k in quant],
                          int(fock.get('nonlinear') or 15), int(fock.get('linear') or 5))
        dressed, e0 = qz['dressed'], qz['dressed'][()]
        for a, ka in enumerate(quant):
            if (a,) in dressed:
                rows[ka]['f_dressed_ghz'] = dressed[(a,)] - e0
            if (a, a) in dressed:
                rows[ka]['alpha_mhz'] = (dressed[(a, a)] - e0 - 2 * (dressed[(a,)] - e0)) * 1e3
                chi[ka][ka] = rows[ka]['alpha_mhz']
            rows[ka]['fock'] = qz['cut'][a]
            for b, kb in enumerate(quant):
                if b > a and (a, b) in dressed:
                    chi[ka][kb] = chi[kb][ka] = (dressed[(a, b)] - dressed[(a,)] - dressed[(b,)] + e0) * 1e3
        return qz['dim']
    except lom.LomError as exc:
        warn.append(str(exc))
        return None


def analyze(data: dict, modes: list[int] | None = None, renorm: bool = True, fock: dict | None = None) -> dict:
    """Quantize an eigenmode result by energy participation.

    Parameters
    ----------
    data : dict
        The result as ``load`` returns it.
    modes : list of int, optional
        The 0-based indices of the modes to use. All modes by default.
    renorm : bool
        Apply pyEPR's renormalization when the result carries field energies.
    fock : dict, optional
        Fock cutoffs ``nonlinear`` (default 15) and ``linear`` (default 5).

    Returns
    -------
    dict
        ``label``, ``path``, ``engine``, ``modes`` (linear and dressed frequencies, α, κ, Q, T1, p and φ_zpf per
        junction), ``chi_mhz`` (full cosine), ``chi1_mhz`` (first order), ``hilbert_dim``, ``junctions`` (with E_J),
        ``renormalized`` and ``warnings``.

    Raises
    ------
    EprError
        If the result has no modes or no junctions, or a mode index is out of range.
    """
    all_modes = data.get('modes') or []
    juncs = data.get('junctions') or []
    if not all_modes:
        raise EprError('The solve has no modes.')
    if not juncs:
        raise EprError('The solve has no junctions: nothing to quantize (its modes are linear).')
    pick = sorted({int(m) for m in modes}) if modes else list(range(len(all_modes)))
    if not pick or pick[0] < 0 or pick[-1] >= len(all_modes):
        raise EprError(f'Modes are numbered 1..{len(all_modes)}.')
    p_all = np.array(data['p'], float).reshape(len(all_modes), len(juncs))
    s_all = np.array(data.get('s') or np.ones_like(p_all), float).reshape(p_all.shape)
    warn = list(data.get('warnings') or [])
    factors: list[float | None] = [None] * len(all_modes)
    if renorm and data.get('energy'):
        p_all, factors = renormalized(p_all, data['energy'])
    p = p_all[pick]
    s = np.where(s_all[pick] < 0, -1.0, 1.0)
    f = np.array([float(all_modes[m]['f_ghz']) for m in pick])
    lj = np.array([float(j['lj_h']) for j in juncs])
    ej = PHI0_RED ** 2 / lj / H_PLANCK / 1e9  # GHz
    phi = s * np.sqrt(np.clip(p, 0, None) * f[:, None] / (2 * ej[None, :]))  # (modes, junctions)

    _convergence_warnings(data, pick, p, len(all_modes), warn)

    rows = [_mode_row(all_modes[m], m, f[k], p[k], s[k], phi[k], ej, juncs, factors[m]) for k, m in enumerate(pick)]
    chi1 = [[float(-np.sum(ej * phi[a] ** 2 * phi[b] ** 2) * 1e3 * (0.5 if a == b else 1)) for b in range(len(pick))]
            for a in range(len(pick))]

    # Only the modes with the most junction participation go into the Fock-space diagonalization.
    quant = sorted(range(len(pick)), key=lambda k: -float(p[k].max()))[:MAX_QUANTIZED]
    quant.sort()
    if len(pick) > MAX_QUANTIZED:
        warn.append(f'{len(pick)} modes: only the {MAX_QUANTIZED} with the most junction participation are quantized '
                    '(pick the modes to choose).')
    chi = [[None] * len(pick) for _ in pick]
    dim = _quantize(f, phi, ej, p, quant, len(juncs), rows, chi, fock, warn)
    if not any(r['kind'] == 'qubit' for r in rows):
        warn.append('No mode has more than half its inductive energy in a junction: no qubit mode among these.')
    return {
        'label': data.get('label'), 'path': data.get('path'), 'engine': data.get('engine'),
        'modes': rows, 'chi_mhz': chi, 'chi1_mhz': chi1, 'hilbert_dim': dim,
        'junctions': [{'name': j['name'], 'lj_nh': j['lj_h'] * 1e9, 'cj_ff': (j.get('cj_f') or 0) * 1e15,
                       'ej_ghz': float(ej[n])} for n, j in enumerate(juncs)],
        'renormalized': bool(renorm and data.get('energy')),
        'warnings': warn,
    }
