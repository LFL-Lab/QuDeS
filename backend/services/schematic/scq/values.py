"""Reading what the user typed into a scqubits part: plain numbers, energies with an optional physical suffix, lists.

An energy is a number in GHz, or a physical value with a suffix that scqubits' circuit grammar reads: ``10fF`` for a
capacitance behind an EC, ``2nH`` behind an EL, ``30nA`` behind an EJ, and ``Hz``, ``J`` or ``eV`` for any of them.
The conversion is scqubits' own ``convert_value_to_GHz``.
"""
from __future__ import annotations

import ast
import json
import math
import re
from typing import Any

from backend.services.schematic.common import SchematicError

PREFIXES = {'T', 'G', 'M', 'k', 'm', 'u', 'n', 'p', 'f'}
UNITS = {'EC': ('Hz', 'J', 'eV', 'F'), 'EL': ('Hz', 'J', 'eV', 'H'), 'EJ': ('Hz', 'J', 'eV', 'A')}
_NUMBER = r'[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?'
_ENERGY = re.compile(rf'^\s*({_NUMBER})\s*([A-Za-z]*)\s*$')
_IDENT = re.compile(r'^[A-Za-zΑ-ωϑ_][A-Za-z0-9_Α-ωϑ]*$')


def number(raw: Any, what: str, component: str | None = None) -> float:
    """Return `raw` as a plain finite number; `what` and `component` go into the error."""
    text = str(raw).strip()
    try:
        value = float(text)
    except ValueError:
        raise SchematicError(f'{what}: cannot read {text!r} as a number', component) from None
    if not math.isfinite(value):
        raise SchematicError(f'{what} must be finite', component)
    return value


def read(spec: dict, raw: Any, owner: str) -> float | int | None:
    """Read parameter `spec` of component `owner` from its text.

    Parameters
    ----------
    spec : dict
        The catalog entry. Its ``type`` is ``'float'`` (the default), ``'int'`` or ``'optfloat'``, and ``positive``,
        ``lo`` and ``hi`` bound it.
    raw : Any
        The typed text.
    owner : str
        The component id, for the error.

    Returns
    -------
    int, float or None
        None only for a blank ``'optfloat'``.

    Raises
    ------
    SchematicError
        If the text is empty, unreadable or out of bounds.
    """
    what = f"{owner} {spec['label'].split(' (')[0].lower()}"
    text = str(raw if raw is not None else '').strip()
    kind = spec.get('type', 'float')
    if text == '':
        if kind == 'optfloat':
            return None
        raise SchematicError(f'{what} is empty', owner)
    value = number(text, what, owner)
    if kind == 'int':
        if value != int(value):
            raise SchematicError(f'{what} must be a whole number', owner)
        value = int(value)
    if spec.get('positive') and value <= 0:
        raise SchematicError(f'{what} must be positive', owner)
    if 'lo' in spec and value < spec['lo']:
        raise SchematicError(f"{what} must be at least {spec['lo']}", owner)
    if 'hi' in spec and value > spec['hi']:
        raise SchematicError(f"{what} must be at most {spec['hi']}", owner)
    return value


def energy_text(spec: dict, raw: Any, owner: str, *, allow_negative: bool = False) -> tuple[str, float]:
    """Read an energy typed as ``0.3`` (GHz) or with a physical suffix such as ``10fF``.

    Parameters
    ----------
    spec : dict
        The catalog entry; its ``quant`` (``'EC'``, ``'EL'`` or ``'EJ'``) gives the allowed physical units.
    raw : Any
        The typed text.
    owner : str
        The component id, for the error.
    allow_negative : bool
        Accept zero and negative energies.

    Returns
    -------
    text : str
        The value as scqubits' circuit grammar reads it.
    ghz : float
        The value in GHz.
    """
    from scqubits.core.circuit_input import convert_value_to_GHz  # pylint: disable=import-outside-toplevel

    what = f"{owner} {spec['label'].lower()}"
    match = _ENERGY.match(str(raw))
    if not match:
        raise SchematicError(f'{what}: cannot read {str(raw).strip()!r}; type GHz or a value with a suffix such as '
                             '10fF', owner)
    value, suffix = float(match.group(1)), match.group(2)
    if not suffix:
        ghz = value
    else:
        allowed = UNITS[spec['quant']]
        prefix = None
        unit = suffix
        if unit not in allowed and len(unit) > 1 and unit[0] in PREFIXES and unit[1:] in allowed:
            prefix, unit = unit[0], unit[1:]
        if unit not in allowed:
            raise SchematicError(f"{what}: unit {suffix!r} is not one of {', '.join(allowed)} "
                                 '(with an optional SI prefix such as f, p, n, u, m, k, M, G)', owner)
        ghz = convert_value_to_GHz(value, (prefix, unit))
    if not math.isfinite(ghz):
        raise SchematicError(f'{what} must be finite', owner)
    if ghz <= 0 and not allow_negative:
        raise SchematicError(f'{what} must be positive', owner)
    return f'{match.group(1)}{suffix}', float(ghz)


def assignments(raw: str, what: str, owner: str, key: re.Pattern = _IDENT) -> dict[str, str]:
    """Read ``a=1, b=2`` as a dict of text values.

    Items are separated by commas, semicolons or new lines, and a blank text gives an empty dict. The names must be
    identifiers unless the pattern `key` says otherwise.

    Raises
    ------
    SchematicError
        If an item has no ``=``, a name is invalid, or a name is given twice.
    """
    found: dict[str, str] = {}
    for item in re.split(r'[,;\n]+', raw or ''):
        item = item.strip()
        if not item:
            continue
        if '=' not in item:
            raise SchematicError(f'{what}: {item!r} should be name=value', owner)
        name, value = (s.strip() for s in item.split('=', 1))
        if not key.match(name):
            raise SchematicError(f'{what}: {name!r} is not a valid name', owner)
        if name in found:
            raise SchematicError(f'{what}: {name} is given twice', owner)
        found[name] = value
    return found


def json_list(raw: str, what: str, owner: str) -> Any:
    """Return the JSON value typed in `raw`; raises SchematicError if it is not valid JSON."""
    try:
        return json.loads(raw)
    except ValueError:
        raise SchematicError(f'{what}: {raw.strip()!r} is not valid JSON (for example [[1],[2,3]])', owner) from None


# ------------------------------------------------------------------ coupling expressions
# scqubits evaluates an InteractionTermStr with Python's eval. Only arithmetic on the declared names and a short list
# of operator functions and methods is allowed here, so nothing else reaches eval.
FUNCTIONS = {'cos', 'sin', 'exp', 'sqrt', 'cosm', 'sinm', 'expm', 'sqrtm'}
METHODS = {'dag', 'conj', 'trans'}
_BINOPS = (ast.Add, ast.Sub, ast.Mult, ast.Div, ast.Pow)


def check_expression(expr: str, names: set[str], owner: str) -> None:
    """Check that a coupling expression is safe to hand to scqubits' eval.

    The expression may hold only arithmetic (``+ - * / **``) on numbers and `names`, the functions ``cos sin exp sqrt
    cosm sinm expm sqrtm`` and the methods ``.dag() .conj() .trans()``.

    Raises
    ------
    SchematicError
        If the expression is not valid Python or uses anything else.
    """
    try:
        tree = ast.parse(expr.strip(), mode='eval')
    except SyntaxError as exc:
        raise SchematicError(f'{owner}: the expression is not valid ({exc.msg})', owner) from None

    def visit(node: ast.AST) -> None:
        if isinstance(node, ast.Expression):
            return visit(node.body)
        if isinstance(node, ast.BinOp) and isinstance(node.op, _BINOPS):
            visit(node.left)
            return visit(node.right)
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            return visit(node.operand)
        if _is_number(node):
            return None
        if isinstance(node, ast.Name):
            if node.id in names:
                return None
            raise SchematicError(f'{owner}: {node.id!r} in the expression is not one of the names you defined '
                                 'or the coupling strength g', owner)
        if isinstance(node, ast.Call) and not node.keywords:
            if isinstance(node.func, ast.Name) and node.func.id in FUNCTIONS:
                for arg in node.args:
                    visit(arg)
                return None
            if isinstance(node.func, ast.Attribute) and node.func.attr in METHODS and not node.args:
                return visit(node.func.value)
        raise SchematicError(f'{owner}: the expression may only use +, -, *, /, **, numbers, your names and cos, sin, '
                             'exp, sqrt, cosm, sinm, expm, sqrtm, .dag(), .conj(), .trans()', owner)

    visit(tree)


def _is_number(node: ast.AST) -> bool:
    """Whether `node` is a numeric literal (booleans are not numbers here)."""
    if not isinstance(node, ast.Constant):
        return False
    return isinstance(node.value, (int, float, complex)) and not isinstance(node.value, bool)
