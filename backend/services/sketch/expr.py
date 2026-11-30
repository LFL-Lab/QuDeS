"""The expression language of the Component Builder: arithmetic over named parameters and point coordinates.

    pad_width / 2 + gap          2 * hypot(p3x - p1x, p3y - p1y)          cos(radians(angle))

The language has numbers, names, ``+ - * / // % **``, unary minus, parentheses, comparisons ``< <= == >= >`` and a
short list of functions. Comparisons chain as in ``4 <= x < 12`` and give 1 when true, else 0; they are the conditions
of ``when``. Nothing else is accepted (no attributes, subscripts, comprehensions or lambdas), so an expression typed
into the builder can neither run code nor loop. It is parsed with ``ast`` and every node is checked against a
whitelist. The same grammar is implemented in frontend/src/sketch/expr.js, and backend/tests/fixtures/sketch_golden.json pins
both to the same answers.

An expression is compiled once to Python source for the code generator and evaluated from the parsed tree for the live
geometry, so what the builder draws is what the generated class computes.
"""
from __future__ import annotations

import ast
import math
import re
from dataclasses import dataclass, field

# A size by category of another size, rather than an equation. tiers(stub_len, 60, 12, 80, 36, 100) is 60 below
# 12, 80 from 12 and 100 from 36: the value of the highest threshold the first argument reaches. The generated code
# carries this same text, so the file reads and runs on its own.
TIERS_SOURCE = '''
def tiers(x, otherwise, *steps):
    """A value by category of x: `otherwise` below every threshold, else the value of the highest threshold x reaches
    (steps: threshold, value, threshold, value, ...)."""
    if len(steps) % 2:
        raise ValueError('tiers takes the value below every threshold, then threshold, value pairs')
    out, reached = otherwise, None
    for t, v in zip(steps[0::2], steps[1::2]):
        if x >= t and (reached is None or t >= reached):
            out, reached = v, t
    return out


def when(*args):
    """A value by condition: when(x < 10, 6, x < 20, 9, 12) is the value of the
    first condition that holds, else the last argument."""
    if len(args) < 3 or len(args) % 2 == 0:
        raise ValueError('when takes condition, value pairs, then the value when none holds')
    for c, v in zip(args[0:-1:2], args[1:-1:2]):
        if c:
            return v
    return args[-1]
'''
_tiers_ns: dict = {}
exec(TIERS_SOURCE, _tiers_ns)  # noqa: S102 - our own source, run once: the same text the generated code carries
tiers = _tiers_ns['tiers']
when = _tiers_ns['when']

FUNCTIONS = {
    'sqrt': math.sqrt, 'sin': math.sin, 'cos': math.cos, 'tan': math.tan, 'asin': math.asin, 'acos': math.acos,
    'atan': math.atan, 'atan2': math.atan2, 'radians': math.radians, 'degrees': math.degrees, 'hypot': math.hypot,
    'abs': abs, 'min': min, 'max': max, 'floor': math.floor, 'ceil': math.ceil, 'round': round, 'tiers': tiers,
    'when': when,
}
_PLAIN = ('abs', 'min', 'max', 'round', 'tiers', 'when')  # called by their own name in generated code (not math.x)
# Comparisons, for the conditions of when(); they chain as in 4 <= x < 12.
_CMP = {ast.Lt: '<', ast.LtE: '<=', ast.Eq: '==', ast.GtE: '>=', ast.Gt: '>'}
CONSTANTS = {'pi': math.pi}
RESERVED = frozenset(FUNCTIONS) | frozenset(CONSTANTS)
# point coordinate variables: p12x, p12y
POINT_VAR = re.compile(r'^p(\d+)([xy])$')
_MAX_LENGTH = 400  # characters in one formula
_MAX_DEPTH = 40  # nesting depth of one formula
_BIN = {ast.Add: '+', ast.Sub: '-', ast.Mult: '*', ast.Div: '/', ast.FloorDiv: '//', ast.Mod: '%', ast.Pow: '**'}
_UNARY = {ast.UAdd: '+', ast.USub: '-'}


def uses_tiers(text: str) -> bool:
    """Whether formula text, or a whole definition as JSON, calls tiers or when.

    The generated code carries those two functions only when it needs them.
    """
    return re.search(r'(?<![A-Za-z0-9_])(tiers|when)\s*\(', str(text)) is not None


# Hexadecimal, binary and octal literals and digit separators, which Python reads and the builder's own reader does not.
_NON_DECIMAL = re.compile(r'(?<![\w.])(?:0[xXbBoO]|\d+(?:_\d+)+)')


class ExprError(ValueError):
    """A formula that cannot be read or evaluated; the message is shown to the user."""


@dataclass(frozen=True)
class Expr:
    """A parsed, checked formula: its text, its syntax tree and the names it refers to."""

    text: str
    tree: ast.AST = field(repr=False, compare=False)
    names: frozenset[str] = frozenset()

    def evaluate(self, env: dict[str, float]) -> float:
        """The formula's value with the names bound as in `env`.

        Raises
        ------
        ExprError
            For an unknown name, a division by zero, a number too large or a non-real result.
        """
        value = _eval(self.tree, env)
        try:
            return float(value)
        except OverflowError:
            raise ExprError('Number too large') from None

    def python(self, rename: dict[str, str] | None = None) -> str:
        """Python source for this expression; functions become ``math.x``, names are looked up in `rename`."""
        return _emit(self.tree, rename or {})


def parse(text: object) -> Expr:
    """Parse and validate a formula.

    Parameters
    ----------
    text : str, int or float
        The formula. A number, or a numeric string, is a formula too.

    Returns
    -------
    Expr

    Raises
    ------
    ExprError
        For a bool, an empty or overlong text, a syntax error, or anything outside the language.
    """
    if isinstance(text, bool):
        raise ExprError('A number or formula is needed')
    if isinstance(text, (int, float)):
        if not math.isfinite(text):
            raise ExprError('Not a finite number')
        text = repr(float(text)) if isinstance(text, float) else str(text)
    if not isinstance(text, str) or not text.strip():
        raise ExprError('Empty expression')
    text = text.strip()
    if len(text) > _MAX_LENGTH:
        raise ExprError('Expression is too long')
    if _NON_DECIMAL.search(text):
        raise ExprError(f'Cannot read "{text}": only decimal numbers are allowed')
    try:
        tree = ast.parse(text, mode='eval').body
    except SyntaxError as exc:
        raise ExprError(f'Cannot read "{text}": {exc.msg}') from None
    names: set[str] = set()
    _check(tree, names, 0)
    return Expr(text, tree, frozenset(names))


def _check(node: ast.AST, names: set[str], depth: int) -> None:
    """Raise ExprError unless every node is in the whitelist; collect the names the formula uses into `names`."""
    if depth > _MAX_DEPTH:
        raise ExprError('Expression is nested too deeply')
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool) or not isinstance(node.value, (int, float)):
            raise ExprError('Only numbers are allowed')
    elif isinstance(node, ast.Name):
        if node.id not in CONSTANTS:
            names.add(node.id)
    elif isinstance(node, ast.BinOp) and type(node.op) in _BIN:
        _check(node.left, names, depth + 1)
        _check(node.right, names, depth + 1)
    elif isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY:
        _check(node.operand, names, depth + 1)
    elif isinstance(node, ast.Compare) and all(type(op) in _CMP for op in node.ops):
        for a in [node.left, *node.comparators]:
            _check(a, names, depth + 1)
    elif isinstance(node, ast.Call):
        if not isinstance(node.func, ast.Name) or node.func.id not in FUNCTIONS or node.keywords:
            name = node.func.id if isinstance(node.func, ast.Name) else 'that'
            raise ExprError(f'{name} is not a function here (use {", ".join(sorted(FUNCTIONS))})')
        for a in node.args:
            _check(a, names, depth + 1)
    else:
        raise ExprError(f'"{ast.unparse(node)}" is not allowed in a formula')


def _eval(node: ast.AST, env: dict[str, float]) -> float:
    """The value of a checked syntax tree, with names bound as in `env`."""
    if isinstance(node, ast.Constant):
        try:
            return float(node.value)  # a float, so ``9 ** 9 ** 9`` overflows at once instead of building a huge integer
        except OverflowError:
            raise ExprError('Number too large') from None
    if isinstance(node, ast.Name):
        if node.id in CONSTANTS:
            return CONSTANTS[node.id]
        try:
            return env[node.id]
        except KeyError:
            raise ExprError(f'Unknown name "{node.id}"') from None
    if isinstance(node, ast.BinOp):
        a, b = _eval(node.left, env), _eval(node.right, env)
        try:
            if isinstance(node.op, ast.Add):
                return a + b
            if isinstance(node.op, ast.Sub):
                return a - b
            if isinstance(node.op, ast.Mult):
                return a * b
            if isinstance(node.op, ast.Div):
                return a / b
            if isinstance(node.op, ast.FloorDiv):
                return a // b
            if isinstance(node.op, ast.Mod):
                return a % b
            result = a ** b
        except ZeroDivisionError:
            raise ExprError('Division by zero') from None
        except OverflowError:
            raise ExprError('Number too large') from None
        if isinstance(result, complex):
            raise ExprError('Result is not a real number')
        return result
    if isinstance(node, ast.UnaryOp):
        v = _eval(node.operand, env)
        return -v if isinstance(node.op, ast.USub) else +v
    if isinstance(node, ast.Compare):  # 1 when every comparison of the chain holds, else 0
        terms = [_eval(a, env) for a in [node.left, *node.comparators]]
        ok = all(_compare(type(op), a, b) for op, a, b in zip(node.ops, terms, terms[1:]))
        return 1 if ok else 0
    if isinstance(node, ast.Call):
        args = [_eval(a, env) for a in node.args]
        try:
            return FUNCTIONS[node.func.id](*args)
        except (ValueError, TypeError, ZeroDivisionError, OverflowError) as exc:
            raise ExprError(f'{node.func.id}: {exc}') from None
    raise ExprError('Unsupported expression')  # unreachable after _check


def _compare(op: type, a: float, b: float) -> bool:
    """One link of a comparison chain; `op` is the ast class of the operator."""
    if op is ast.Lt:
        return a < b
    if op is ast.LtE:
        return a <= b
    if op is ast.Eq:
        return a == b
    if op is ast.GtE:
        return a >= b
    return a > b


def _emit(node: ast.AST, rename: dict[str, str]) -> str:
    """Python source of a checked syntax tree, every operation in parentheses so precedence never matters."""
    if isinstance(node, ast.Constant):
        return repr(node.value)
    if isinstance(node, ast.Name):
        return 'math.pi' if node.id == 'pi' else rename.get(node.id, node.id)
    if isinstance(node, ast.BinOp):
        return f'({_emit(node.left, rename)} {_BIN[type(node.op)]} {_emit(node.right, rename)})'
    if isinstance(node, ast.UnaryOp):
        return f'({_UNARY[type(node.op)]}{_emit(node.operand, rename)})'
    if isinstance(node, ast.Compare):
        parts = [_emit(node.left, rename)]
        for op, b in zip(node.ops, node.comparators):
            parts += [_CMP[type(op)], _emit(b, rename)]
        return f'({" ".join(parts)})'
    if isinstance(node, ast.Call):
        fn = node.func.id
        prefix = '' if fn in _PLAIN else 'math.'
        return f'{prefix}{fn}({", ".join(_emit(a, rename) for a in node.args)})'
    raise ExprError('Unsupported expression')


def number(value: float) -> str:
    """A number as the shortest text that reads back exactly."""
    if float(value).is_integer() and abs(value) < 1e15:
        return str(int(value))
    return repr(float(value))
