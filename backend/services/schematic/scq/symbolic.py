"""The symbolic side of the scqubits engine.

For a circuit this is its Hamiltonian, Lagrangian and potential, the variable transformation scqubits chose, and the
external fluxes with their loops. For a predefined subsystem and for the composite system it is the Hamiltonian as
text.
"""
from __future__ import annotations

# scqubits builds its symbolic expressions with plain exceptions, so they are reported, not caught by type.
# pylint: disable=broad-exception-caught
from typing import Any

import numpy as np

from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog, spectrum
from backend.services.schematic.scq.model import Model, Sub

FORMULAS = {
    'transmon': 'H = 4 EC (n - ng)² - EJ cos φ',
    'tunable_transmon': 'H = 4 EC (n - ng)² - EJ(Φ) cos φ,   EJ(Φ) = EJmax √(cos²(πΦ/Φ0) + d² sin²(πΦ/Φ0))',
    'fluxonium': 'H = 4 EC n² + ½ EL φ² - EJ cos(φ - 2π Φ/Φ0)',
    'flux_qubit': 'H = 4 Σ (EC⁻¹)ij (ni - ngi)(nj - ngj) - EJ1 cos φ1 - EJ2 cos φ2 - EJ3 cos(2πΦ/Φ0 + φ1 - φ2)',
    'zeropi': 'H(φ, θ): the zero-pi circuit of Brooks, Kitaev and Preskill with the parameters of the ZeroPi class '
              '(φ on a grid, θ in the charge basis)',
    'full_zeropi': 'H = H(φ, θ) + H(ζ) + the couplings of the disorder dC, dEL, dEJ, dCJ (scqubits FullZeroPi)',
    'cos2phi': 'H(φ, θ, ζ) of the cos 2φ circuit with the parameters of the Cos2PhiQubit class',
    'generic_qubit': 'H = ½ E σz',
    'oscillator': 'H = E_osc a†a',
    'kerr_oscillator': 'H = E_osc a†a - K (a†)² a²',
}

_MATRIX_DECIMALS = 6  # decimals of a transformation matrix entry as shown
_NEGLIGIBLE_COEFFICIENT = 5e-9  # coefficients below this are left out of a transformation equation


def _expr(e: Any) -> dict[str, str]:
    """A sympy expression as plain text and LaTeX ('' if sympy cannot write it)."""
    import sympy  # pylint: disable=import-outside-toplevel
    formatted = {'text': str(e)}
    try:
        formatted['latex'] = sympy.latex(e)
    except Exception:
        formatted['latex'] = ''
    return formatted


def _matrix_text(m: np.ndarray) -> list[list[float]]:
    """A matrix as rounded floats; adding 0.0 turns -0.0 into 0.0."""
    return [[round(float(x), _MATRIX_DECIMALS) + 0.0 for x in row] for row in np.asarray(m)]


def _term_text(v: float, name: str) -> str:
    """One signed term ``+ 0.5 φ1`` of a linear equation; a coefficient of 1 is not written."""
    if abs(v) < _NEGLIGIBLE_COEFFICIENT:
        return ''
    magnitude = f'{abs(v):.4g}'
    sign = '-' if v < 0 else '+'
    coefficient = '' if magnitude == '1' else magnitude + ' '
    return f'{sign} {coefficient}{name} '


def _equation(lhs: str, row, names: list[str]) -> str:
    """The equation ``lhs = sum of row[i] names[i]`` as text."""
    body = ''.join(_term_text(float(c), n) for c, n in zip(row, names)).strip()
    if body.startswith('+ '):
        body = body[2:]
    return f'{lhs} = {body or "0"}'


def circuit(sub: Sub) -> dict[str, Any]:
    """Return everything symbolic scqubits knows about a circuit subsystem.

    Raises
    ------
    SchematicError
        If scqubits cannot build the Hamiltonian, Lagrangian or potential.
    """
    c = sub.obj
    result: dict[str, Any] = {'kind': 'circuit', 'name': sub.id, 'description': sub.info['yaml'],
                              'variables': {k: [int(i) for i in v] for k, v in c.var_categories.items()}}
    try:
        result['hamiltonian'] = _expr(c.sym_hamiltonian(return_expr=True))
        result['lagrangian'] = _expr(c.sym_lagrangian(vars_type='node', return_expr=True))
        result['lagrangian_new'] = _expr(c.sym_lagrangian(vars_type='new', return_expr=True))
        result['potential'] = _expr(c.potential_symbolic)
    except Exception as exc:
        raise SchematicError(f'{sub.id}: the symbolic expressions could not be built ({exc})', sub.parts[0]) from None
    result['transformation'] = _transformation(c, sub.info['settings']['basis_completion'])
    result |= {'external_fluxes': _external_fluxes(c, sub.info['branches']),
               'offset_charges': [s.name for s in c.offset_charges],
               'free_charges': [s.name for s in c.free_charges],
               'cutoffs': {k: int(getattr(c, k)) for k in c.cutoff_names}, 'grounded': bool(c.is_grounded),
               'ext_basis': c.ext_basis, 'harmonic': bool(c.is_purely_harmonic), 'hilbert_dim': int(c.hilbertdim())}
    if c.hierarchical_diagonalization:
        result['subsystems'] = _hierarchy(c)
        result['system_hierarchy'] = c.system_hierarchy
    return result


def _transformation(c, basis_completion: str) -> dict[str, Any]:
    """The node-to-new variable transformation, as matrices and as equations both ways."""
    matrix = np.asarray(c.transformation_matrix, dtype=float)
    size = matrix.shape[0]
    theta = [f'θ{i}' for i in range(1, size + 1)]
    phi = [f'φ{i}' for i in range(1, size + 1)]
    inverse = np.linalg.inv(matrix)
    return {
        'matrix': _matrix_text(matrix), 'inverse': _matrix_text(inverse),
        'new_in_node': [_equation(theta[i], inverse[i], phi) for i in range(size)],
        'node_in_new': [_equation(phi[i], matrix[i], theta) for i in range(size)],
        'basis_completion': basis_completion,
    }


def _external_fluxes(c, branches: list[dict]) -> list[dict]:
    """Each external flux with its closure branch and loop, by part name; empty if scqubits cannot say."""
    by_index = {b['index']: b['part'] for b in branches}
    fluxes = []
    try:
        for sym, (branch, loop) in c.sym_external_fluxes().items():
            fluxes.append({'flux': str(sym), 'branch': by_index.get(getattr(branch, 'index', None), str(branch)),
                           'loop': [by_index.get(getattr(b, 'index', None), str(b)) for b in loop]})
    except Exception:
        fluxes = []
    return fluxes


def _hierarchy(c) -> list[dict]:
    """The subsystems of a hierarchically diagonalized circuit, with their Hamiltonians where scqubits gives them."""
    subsystems = []
    for k, sub_circuit in enumerate(c.subsystems):
        try:
            subsystems.append({'index': k, 'variables': sub_circuit.system_hierarchy,
                               'dim': int(sub_circuit.truncated_dim),
                               'hamiltonian': _expr(c.sym_hamiltonian(subsystem_index=k, return_expr=True))})
        except Exception:
            subsystems.append({'index': k, 'variables': getattr(sub_circuit, 'system_hierarchy', None),
                               'dim': int(sub_circuit.truncated_dim)})
    return subsystems


def block(sub: Sub) -> dict[str, Any]:
    """Return the Hamiltonian formula and parameters of a predefined block."""
    spec = catalog.SUBSYSTEMS[sub.type]
    return {'kind': 'block', 'name': sub.id, 'cls': spec['cls'], 'formula': FORMULAS[sub.type],
            'description': spec['description'], 'params': dict(sub.params)}


def _describe(sub: Sub) -> dict[str, Any]:
    """`circuit` or `block`, by the subsystem's kind."""
    if sub.kind == 'circuit':
        return circuit(sub)
    return block(sub)


def hamiltonian(model: Model, target: str | None) -> dict[str, Any]:
    """Return the Hamiltonian of subsystem `target`, or of the whole system when there is no target."""
    sub = spectrum.target_of(model, target)
    if sub:
        return _describe(sub)
    parts = [_describe(s) for s in model.subs]
    interactions = [{'id': link.id, 'between': [model.subs[link.a].id, model.subs[link.b].id], 'mode': link.mode,
                     'text': link.text} for link in model.links]
    return {'kind': 'system', 'subsystems': parts, 'interactions': interactions,
            'formula': 'H = Σ H_subsystem + Σ interaction terms,   with each subsystem Hamiltonian truncated to its '
                       'lowest levels'}
