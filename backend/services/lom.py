"""Lumped-oscillator-model (LOM) analysis of a Q3D capacitance matrix.

This is post-processing only. It takes a Maxwell capacitance matrix of the signal nets, with ground excluded as Q3D
exports it when there is a ground net, plus a circuit description: junctions between nets and resonators hung on nets.
It then quantizes the circuit in four steps.

1. Nets marked grounded are removed (held at 0 V). Junction capacitances Cj and resonator capacitances are added to C.
2. The inductive branches (junction Lj, resonator Lr) give the inverse inductance matrix. Node-flux directions with no
   inductive energy, such as isolated islands or the common mode of a floating qubit, are free coordinates. Their
   conjugate charge is conserved and set to 0, which yields the effective inverse capacitance of the rest.
3. The normal modes of the linearized circuit, with the junctions as inductors, give the mode frequencies and each
   junction's zero-point phase in each mode.
4. H = sum_m hbar w_m a_m^+ a_m - sum_j E_J [cos(phi_j) + phi_j^2/2 - 1],
   with phi_j = sum_m phi_zpf[j, m] (a_m + a_m^+), is diagonalized in a truncated Fock basis with the full cosine
   rather than a phi^4 expansion. That gives the dressed 0->1 frequencies, the anharmonicities and the cross-Kerr
   (dispersive) shifts, the same quantities pyEPR gives from an HFSS eigenmode solve.

Offset charges are ignored (transmon regime).
"""
from __future__ import annotations

import math
import re
from pathlib import Path

import numpy as np
from scipy.linalg import eigh, expm

H_PLANCK = 6.62607015e-34
HBAR = H_PLANCK / (2 * math.pi)
E_CHARGE = 1.602176634e-19
PHI0_RED = HBAR / (2 * E_CHARGE)  # reduced flux quantum, Wb

CAP_UNITS = {'F': 1.0, 'mF': 1e-3, 'uF': 1e-6, 'nF': 1e-9, 'pF': 1e-12, 'fF': 1e-15, 'aF': 1e-18}
_PREFIX = {'': 1.0, 'm': 1e-3, 'u': 1e-6, 'µ': 1e-6, 'n': 1e-9, 'p': 1e-12, 'f': 1e-15, 'a': 1e-18}
GROUND = 'ground'
MAX_DIM = 3000  # largest Fock-space dimension the default cutoffs aim for

_NONLINEAR_PARTICIPATION = 0.05  # a mode with more junction participation than this is treated as nonlinear (a qubit)
_DOMINANT_PARTICIPATION = 0.5  # a mode is labeled after an inductor holding more than half its inductive energy
_MIN_EJ_OVER_EC = 20  # below this E_J/E_C the transmon's offset-charge dispersion matters
_OPERATOR_PAD = 12  # extra Fock levels used when exponentiating a mode's phase operator


class LomError(ValueError):
    """An input the LOM analysis cannot use, or a circuit it cannot quantize."""


# ------------------------------------------------------------------ input

def parse_cap_file(text: str) -> dict:
    """Parse a Q3D capacitance-matrix export.

    Returns
    -------
    dict
        ``nets``, ``matrix`` (rows of floats in ``unit``), ``unit`` (from the "C Units" line, fF by default) and
        ``solution`` (the file's first line).

    Raises
    ------
    LomError
        If there is no "Capacitance Matrix" block or it is not square.
    """
    lines = text.splitlines()
    unit = 'fF'
    unit_match = re.search(r'C Units:\s*([A-Za-z]+)', text)
    if unit_match and unit_match.group(1) in CAP_UNITS:
        unit = unit_match.group(1)
    solution = lines[0].strip() if lines else ''
    start = next((i for i, line in enumerate(lines) if line.strip().lower() == 'capacitance matrix'), None)
    if start is None:
        raise LomError('No "Capacitance Matrix" block found - is this a Q3D matrix export?')
    header, rows = None, []
    for line in lines[start + 1:]:
        if not line.strip():
            if rows:
                break
            continue
        parts = line.split()
        if header is None:
            header = parts
            continue
        if len(parts) != len(header) + 1:
            break
        rows.append([float(v) for v in parts[1:]])
    if not header or len(rows) != len(header):
        raise LomError('Could not read a square capacitance matrix from the file.')
    return {'nets': header, 'matrix': rows, 'unit': unit, 'solution': solution}


def load_cap_file(path: str | Path) -> dict:
    """Read a Q3D capacitance export from disk, as ``parse_cap_file`` plus ``path``.

    When the app's Q3D build wrote circuit hints beside the export (``<name>_circuit.json`` next to
    ``<name>_capacitance.txt``), they are returned under ``circuit``.
    """
    file_path = Path(path)
    if not file_path.is_file():
        raise LomError(f'File not found: {file_path}')
    parsed = parse_cap_file(file_path.read_text(encoding='utf-8', errors='replace'))
    parsed['path'] = str(file_path)
    hints = file_path.with_name(file_path.name.replace('_capacitance.txt', '_circuit.json'))
    if hints != file_path and hints.is_file():
        import json

        try:
            parsed['circuit'] = json.loads(hints.read_text(encoding='utf-8'))
        except ValueError:
            pass
    return parsed


def quantity(value, unit: str, default_prefix: str) -> float:
    """Convert a value with an optional SI prefix and unit to SI.

    ``'10nH'``, ``'10 nH'`` and ``10`` (read in ``default_prefix`` + ``unit``) all work. A bare number string such as
    ``'10'`` is also read in the default prefix.

    Raises
    ------
    LomError
        If the value is missing or cannot be read.
    """
    if value is None or value == '':
        raise LomError(f'Missing value ({unit}).')
    if isinstance(value, (int, float)):
        return float(value) * _PREFIX[default_prefix]
    text = str(value).strip().replace(' ', '')
    match = re.fullmatch(rf'([-+0-9.eE]+)([munpfaµ]?){unit}?', text)
    if not match:
        raise LomError(f'Cannot read {value!r} as a quantity in {unit}.')
    if match.group(2) or text.endswith(unit):
        prefix = match.group(2)
    else:
        prefix = default_prefix
    return float(match.group(1)) * _PREFIX[prefix]


# ------------------------------------------------------------------ circuit

def _resonator_lc(freq_hz: float, z0: float, kind: str) -> tuple[float, float]:
    """Lumped (L, C) equivalent near resonance of a resonator seen from its open, coupled end.

    A quarter-wave line gives C = pi / (4 w Z0), a half-wave line C = pi / (2 w Z0), and a lumped resonator
    Z0 = sqrt(L / C).
    """
    w = 2 * math.pi * freq_hz
    capacitance = {'quarter': math.pi / (4 * w * z0), 'half': math.pi / (2 * w * z0)}.get(kind, 1 / (w * z0))
    return 1 / (w * w * capacitance), capacitance


def build_circuit(spec: dict) -> dict:
    """Assemble the node capacitance and inverse inductance matrices of a circuit.

    Parameters
    ----------
    spec : dict
        ``nets`` and ``matrix`` (in ``unit``, fF by default), ``grounded`` nets, ``junctions`` (``name``, nets ``a``
        and ``b``, ``lj`` and optional ``cj``) and ``resonators`` (``name``, ``net``, ``freq_ghz``, ``z0``, ``kind``).

    Returns
    -------
    dict
        ``nodes``, ``c`` (F), ``linv`` (1/H), ``junctions``, ``resonators``, ``inductors`` (junctions first) and
        ``grounded``.

    Raises
    ------
    LomError
        For a matrix that does not match the nets, unknown nets, non-positive values or no junction.
    """
    nets = list(spec['nets'])
    cmat = np.asarray(spec['matrix'], dtype=float) * CAP_UNITS.get(spec.get('unit') or 'fF', 1e-15)
    if cmat.shape != (len(nets), len(nets)):
        raise LomError('Capacitance matrix size does not match the net list.')
    cmat = (cmat + cmat.T) / 2
    grounded = set(spec.get('grounded') or [])
    nodes = [n for n in nets if n not in grounded]
    if not nodes:
        raise LomError('Every net is grounded - nothing to analyze.')
    node_index = {n: i for i, n in enumerate(nodes)}
    keep = [nets.index(n) for n in nodes]
    c = cmat[np.ix_(keep, keep)].copy()
    linv = np.zeros_like(c)

    def branch_vector(a, b):
        """Incidence vector of a branch from net a to net b, ground and grounded nets dropped."""
        v = np.zeros(len(nodes))
        for name, sign in ((a, 1.0), (b, -1.0)):
            if name in (GROUND, '', None) or name in grounded:
                continue
            if name not in node_index:
                raise LomError(f'Unknown net {name!r}.')
            v[node_index[name]] += sign
        return v

    junctions = []
    for k, junction in enumerate(spec.get('junctions') or [], 1):
        name = junction.get('name') or f'J{k}'
        v = branch_vector(junction.get('a'), junction.get('b'))
        if not v.any():
            raise LomError(f'Junction {name} is not connected to any ungrounded net.')
        lj = quantity(junction.get('lj'), 'H', 'n')
        if lj <= 0:
            raise LomError(f'Junction {name}: Lj must be positive.')
        cj = quantity(junction.get('cj') or 0, 'F', 'f')
        c += cj * np.outer(v, v)
        linv += np.outer(v, v) / lj
        junctions.append({'name': name, 'a': junction.get('a'), 'b': junction.get('b'), 'lj': lj, 'cj': cj, 'v': v,
                          'ej_ghz': PHI0_RED ** 2 / lj / H_PLANCK / 1e9})
    if not junctions:
        raise LomError('Add at least one junction.')

    inductors = [{'name': j['name'], 'kind': 'junction', 'l': j['lj'], 'v': j['v']} for j in junctions]
    resonators = []
    for k, resonator in enumerate(spec.get('resonators') or [], 1):
        name = resonator.get('name') or f'R{k}'
        v = branch_vector(resonator.get('net'), GROUND)
        if not v.any():
            raise LomError(f'Resonator {name} is attached to a grounded or unknown net.')
        freq_hz = float(resonator.get('freq_ghz') or 0) * 1e9
        z0 = float(resonator.get('z0') or 50)
        if freq_hz <= 0 or z0 <= 0:
            raise LomError(f'Resonator {name}: frequency and impedance must be positive.')
        lr, cr = _resonator_lc(freq_hz, z0, resonator.get('kind') or 'quarter')
        c += cr * np.outer(v, v)
        linv += np.outer(v, v) / lr
        resonators.append({'name': name, 'net': resonator.get('net'), 'l': lr, 'c': cr, 'bare_ghz': freq_hz / 1e9})
        inductors.append({'name': name, 'kind': 'resonator', 'l': lr, 'v': v})
    return {'nodes': nodes, 'c': c, 'linv': linv, 'junctions': junctions, 'resonators': resonators,
            'inductors': inductors, 'grounded': sorted(grounded)}


def normal_modes(circ: dict) -> dict:
    """Normal modes of the linearized circuit from ``build_circuit``.

    The node space is split into the range of the inverse inductance matrix and its null space. The null-space
    coordinates are free: their charge is set to 0, which leaves an effective inverse capacitance on the range.

    Returns
    -------
    dict
        ``omega`` (rad/s), ``phi_nodes`` (node-flux zero-point amplitude of each mode as columns, Wb),
        ``kinv_nodes`` (effective inverse capacitance in node space, 1/F) and ``n_free``.

    Raises
    ------
    LomError
        If the effective capacitance is not positive definite.
    """
    c, linv = circ['c'], circ['linv']
    w_l, vecs = np.linalg.eigh(linv)
    tol = 1e-9 * max(abs(w_l).max(), 1e-30)
    in_range = w_l > tol
    s_range, s_null = vecs[:, in_range], vecs[:, ~in_range]
    s = np.hstack([s_range, s_null])
    n_range = s_range.shape[1]
    kinv = np.linalg.inv(s.T @ c @ s)[:n_range, :n_range]
    kinv = (kinv + kinv.T) / 2
    kw, kv = np.linalg.eigh(kinv)
    if kw.min() <= 0:
        raise LomError('The capacitance matrix is not positive definite on the circuit nodes.')
    ksqrt = kv @ np.diag(np.sqrt(kw)) @ kv.T
    mmat = np.diag(w_l[in_range])
    omega2, u = np.linalg.eigh(ksqrt @ mmat @ ksqrt)
    omega = np.sqrt(np.clip(omega2, 0, None))
    phi_nodes = s_range @ ksqrt @ u @ np.diag(np.sqrt(HBAR / (2 * omega)))
    kinv_nodes = s_range @ kinv @ s_range.T  # for E_C per junction
    return {'omega': omega, 'phi_nodes': phi_nodes, 'kinv_nodes': kinv_nodes, 'n_free': int((~in_range).sum())}


# ------------------------------------------------------------------ quantum

def _default_cutoffs(p_max: np.ndarray, nonlinear: int, linear: int) -> list[int]:
    """Fock cutoff per mode: ``nonlinear`` for junction-like modes, ``linear`` otherwise, trimmed to ``MAX_DIM``."""
    cut = [nonlinear if p > _NONLINEAR_PARTICIPATION else linear for p in p_max]
    while np.prod(cut, dtype=float) > MAX_DIM:
        k = int(np.argmax(cut))
        if cut[k] <= 2:
            break
        cut[k] -= 1
    return cut


def _mode_ops(n: int, phase: float, pad: int = _OPERATOR_PAD):
    """The position operator a + a^+ and exp(i phase (a + a^+)) of one mode, truncated to ``n`` levels.

    The exponential is taken on a larger space and then truncated, which has a much smaller truncation error than
    exponentiating the truncated operator.
    """
    a = np.diag(np.sqrt(np.arange(1, n + pad)), 1)
    x = a + a.T
    d = expm(1j * phase * x)[:n, :n]
    return x[:n, :n], d


def _kron_all(mats: list[np.ndarray]) -> np.ndarray:
    """Kronecker product of the matrices in order."""
    product = mats[0]
    for m in mats[1:]:
        product = np.kron(product, m)
    return product


def _fock_hamiltonian(f_lin, zpf, ej_ghz, cut, dim) -> np.ndarray:
    """The full-cosine Hamiltonian in the truncated Fock basis, in GHz."""
    n_modes = len(f_lin)
    eyes = [np.eye(n) for n in cut]
    h = np.zeros((dim, dim))
    for m in range(n_modes):
        mats = list(eyes)
        mats[m] = np.diag(np.arange(cut[m], dtype=float))
        h += f_lin[m] * _kron_all(mats)
    for j, ej in enumerate(ej_ghz):
        xs, ds = [], []
        for m in range(n_modes):
            x, d = _mode_ops(cut[m], zpf[j, m])
            xs.append(x)
            ds.append(d)
        cos_phi = _kron_all(ds).real
        # phi^2 = sum_mn zpf_m zpf_n x_m x_n is built term by term from Kronecker products of small matrices. A dense
        # matmul in the full space would be slow, and numpy may have no optimized BLAS.
        phi2 = np.zeros((dim, dim))
        for m in range(n_modes):
            for n in range(m, n_modes):
                mats = list(eyes)
                if m == n:
                    mats[m] = zpf[j, m] ** 2 * (xs[m] @ xs[m])
                else:
                    mats[m] = 2 * zpf[j, m] * zpf[j, n] * xs[m]
                    mats[n] = xs[n]
                phi2 += _kron_all(mats)
        h -= ej * (cos_phi + phi2 / 2 - np.eye(dim))
    return h


def _fock_targets(cut: list[int]) -> dict[tuple, tuple]:
    """The bare Fock states needed: vacuum, single and double excitations, and pairs of single excitations."""
    n_modes = len(cut)
    targets = {(): tuple([0] * n_modes)}
    for m in range(n_modes):
        if cut[m] > 1:
            targets[(m,)] = tuple(1 if i == m else 0 for i in range(n_modes))
        if cut[m] > 2:
            targets[(m, m)] = tuple(2 if i == m else 0 for i in range(n_modes))
        for n in range(m + 1, n_modes):
            if cut[m] > 1 and cut[n] > 1:
                targets[(m, n)] = tuple(1 if i in (m, n) else 0 for i in range(n_modes))
    return targets


def quantize(f_lin_ghz, zpf, ej_ghz, p_junction, nonlinear: int = 10, linear: int = 5) -> dict:
    """Diagonalize the full-cosine circuit Hamiltonian in a truncated Fock basis.

    H = sum_m h f_m a_m^+ a_m - sum_j E_J [cos(phi_j) + phi_j^2/2 - 1], with phi_j = sum_m zpf[j, m] (a_m + a_m^+).

    Parameters
    ----------
    f_lin_ghz : array_like
        Linear mode frequencies, in GHz.
    zpf : array_like, shape (junctions, modes)
        Zero-point phase of each junction in each mode.
    ej_ghz : array_like
        Josephson energy of each junction, in GHz.
    p_junction : array_like
        Each mode's largest junction participation, which sets its Fock cutoff.
    nonlinear, linear : int
        Fock cutoffs for nonlinear (qubit-like) and linear modes.

    Returns
    -------
    dict
        ``cut``, ``dim`` and ``dressed``: the dressed energies in GHz of the states needed for the dressed frequencies,
        anharmonicities and cross-Kerr shifts, keyed ``()`` for the ground state, ``(m,)`` for one photon in mode m,
        ``(m, m)`` for two, and ``(m, n)`` for one in each of m and n.

    Raises
    ------
    LomError
        If the Hilbert space is more than 1.5 times ``MAX_DIM``.
    """
    f_lin = np.asarray(f_lin_ghz, float)
    zpf = np.asarray(zpf, float).reshape(len(ej_ghz), len(f_lin))
    n_modes = len(f_lin)
    cut = _default_cutoffs(np.asarray(p_junction, float), nonlinear, linear)
    dim = int(np.prod(cut))
    if dim > MAX_DIM * 1.5:
        raise LomError(f'Hilbert space too large ({dim}); lower the Fock cutoffs.')

    h = _fock_hamiltonian(f_lin, zpf, ej_ghz, cut, dim)

    def index(occ):
        k = 0
        for m in range(n_modes):
            k = k * cut[m] + occ[m]
        return k

    targets = _fock_targets(cut)
    # Solve for enough of the lowest eigenstates to cover every target, judged by the bare diagonal energies.
    bare = np.diag(h).copy()
    top = max(bare[index(o)] for o in targets.values())
    n_eig = int(min(dim, max(20, (bare <= top * 1.3 + 1.0).sum() + 10)))
    evals, evecs = eigh(h, subset_by_index=[0, n_eig - 1])
    dressed = {}
    for key, occ in targets.items():
        k = index(occ)
        dressed[key] = float(evals[int(np.argmax(np.abs(evecs[k, :]) ** 2))])
    return {'cut': cut, 'dim': dim, 'dressed': dressed}


def _mode_labels(part: np.ndarray, inductors: list[dict]) -> list[str]:
    """Each mode's label: the inductor holding most of its energy, or 'mixed' when none holds more than half."""
    labels = []
    for m in range(part.shape[1]):
        i = int(np.argmax(part[:, m]))
        if part[i, m] > _DOMINANT_PARTICIPATION:
            labels.append(inductors[i]['name'])
        else:
            labels.append('mixed')
    return labels


def _mode_kind(p_junction: float, label: str, resonator_names: set[str]) -> str:
    """'qubit', 'resonator' or 'linear' for a mode."""
    if p_junction > _NONLINEAR_PARTICIPATION:
        return 'qubit'
    if label in resonator_names:
        return 'resonator'
    return 'linear'


def _kerr_matrix(modes: list[dict], dressed: dict, e0: float) -> list[list]:
    """Anharmonicities on the diagonal and cross-Kerr shifts off it, in MHz (None where not computed)."""
    n_modes = len(modes)
    chi = [[None] * n_modes for _ in range(n_modes)]
    for m in range(n_modes):
        chi[m][m] = modes[m]['alpha_mhz']
        for n in range(m + 1, n_modes):
            if (m, n) in dressed:
                shift = (dressed[(m, n)] - dressed[(m,)] - dressed[(n,)] + e0) * 1e3
                chi[m][n] = chi[n][m] = float(shift)
    return chi


def _junction_row(junction: dict, kinv_nodes: np.ndarray) -> dict:
    """One junction's energies and the capacitance C_sigma = e^2 / 2 E_C it sees."""
    v = junction['v']
    ec_ghz = E_CHARGE ** 2 * float(v @ kinv_nodes @ v) / 2 / H_PLANCK / 1e9
    return {
        'name': junction['name'], 'a': junction['a'], 'b': junction['b'],
        'lj_nh': junction['lj'] * 1e9, 'cj_ff': junction['cj'] * 1e15,
        'ej_ghz': junction['ej_ghz'], 'ec_ghz': ec_ghz, 'ej_over_ec': junction['ej_ghz'] / ec_ghz,
        'c_sigma_ff': E_CHARGE ** 2 / (2 * ec_ghz * 1e9 * H_PLANCK) * 1e15,
    }


def analyze(spec: dict) -> dict:
    """Quantize a circuit built on a capacitance matrix.

    Parameters
    ----------
    spec : dict
        The circuit as ``build_circuit`` takes it, plus optional ``fock`` cutoffs ``nonlinear`` (default 10) and
        ``linear`` (default 5).

    Returns
    -------
    dict
        ``nodes``, ``grounded``, ``modes`` (linear and dressed frequencies in GHz, anharmonicity in MHz,
        participations), ``chi_mhz``, ``junctions``, ``resonators``, ``hilbert_dim``, ``free_coordinates`` and
        ``warnings``.

    Raises
    ------
    LomError
        For an invalid circuit, one with no modes, or a Hilbert space that is too large.
    """
    circ = build_circuit(spec)
    nm = normal_modes(circ)
    omega, phi_nodes = nm['omega'], nm['phi_nodes']
    n_modes = len(omega)
    warnings = []
    if n_modes == 0:
        raise LomError('The circuit has no modes (no inductive branch between distinct potentials).')
    if nm['n_free']:
        warnings.append(f"{nm['n_free']} free (zero-frequency) coordinate(s) removed - floating islands or a "
                        'floating qubit\'s common mode; their charge is taken as 0.')

    inductors = circ['inductors']
    # zero-point phase of each inductor in each mode, and its share of the mode's inductive energy (sums to 1)
    zpf = np.array([[ind['v'] @ phi_nodes[:, m] / PHI0_RED for m in range(n_modes)] for ind in inductors])
    energy = np.array([[(PHI0_RED * zpf[i, m]) ** 2 / (2 * ind['l']) for m in range(n_modes)]
                       for i, ind in enumerate(inductors)])
    part = energy / (HBAR * omega / 4)[None, :]
    nj = len(circ['junctions'])
    p_junction = part[:nj].max(axis=0) if nj else np.zeros(n_modes)

    fock = spec.get('fock') or {}
    f_lin = omega / (2 * math.pi) / 1e9  # GHz
    q = quantize(f_lin, zpf[:nj], [junc['ej_ghz'] for junc in circ['junctions']], p_junction,
                 int(fock.get('nonlinear') or 10), int(fock.get('linear') or 5))
    cut, dim, dressed = q['cut'], q['dim'], q['dressed']
    e0 = dressed[()]

    labels = _mode_labels(part, inductors)
    resonator_names = {r['name'] for r in circ['resonators']}
    modes = []
    for m in range(n_modes):
        f01 = dressed.get((m,), math.nan) - e0
        alpha = dressed.get((m, m), math.nan) - e0 - 2 * f01 if (m, m) in dressed else None
        modes.append({
            'mode': m + 1,
            'label': labels[m],
            'kind': _mode_kind(p_junction[m], labels[m], resonator_names),
            'f_linear_ghz': float(f_lin[m]),
            'f_ghz': float(f01),
            'alpha_mhz': float(alpha * 1e3) if alpha is not None else None,
            'fock': cut[m],
            'participation': {ind['name']: float(part[i, m]) for i, ind in enumerate(inductors)},
        })
    chi = _kerr_matrix(modes, dressed, e0)

    junctions = [_junction_row(junc, nm['kinv_nodes']) for junc in circ['junctions']]
    low = [j['name'] for j in junctions if j['ej_over_ec'] < _MIN_EJ_OVER_EC]
    if low:
        warnings.append(f"E_J/E_C < {_MIN_EJ_OVER_EC:g} for {', '.join(low)}: offset-charge dispersion (not modeled) can shift "
                        'levels by MHz or more.')
    for r in circ['resonators']:
        if not any(mo['label'] == r['name'] for mo in modes):
            warnings.append(f"No mode is dominated by resonator {r['name']} - it hybridizes strongly.")
    if max(cut) <= 3:
        warnings.append('Fock cutoffs are very low; anharmonicities may be inaccurate.')
    return {
        'nodes': circ['nodes'],
        'grounded': circ['grounded'],
        'modes': modes,
        'chi_mhz': chi,
        'junctions': junctions,
        'resonators': [{'name': r['name'], 'net': r['net'], 'bare_ghz': r['bare_ghz'], 'l_nh': r['l'] * 1e9,
                        'c_ff': r['c'] * 1e15} for r in circ['resonators']],
        'hilbert_dim': dim,
        'free_coordinates': nm['n_free'],
        'warnings': warnings,
    }
