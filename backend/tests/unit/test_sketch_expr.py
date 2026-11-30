"""The Component Builder's formula language (services/sketch/expr.py).

Rules: numbers, names, + - * / // % **, unary minus, parentheses and a fixed list of functions - nothing else, so a formula
typed into the builder can never run code. Names are looked up in the environment given; the same text compiles to Python
source for the generated class.
"""
import math

import pytest

from backend.services.sketch import expr as ex


def ev(text, **env):
    return ex.parse(text).evaluate(env)


@pytest.mark.parametrize('text, expected', [
    ('1 + 2 * 3', 7), ('(1 + 2) * 3', 9), ('2 ** 3 ** 2', 512), ('-2 ** 2', -4), ('7 // 2', 3), ('7 % 4', 3), ('10 / 4', 2.5),
    ('-(3 - 5)', 2), ('+4', 4), ('1e3', 1000), ('.5 + .25', 0.75),
    ('sqrt(16)', 4), ('hypot(3, 4)', 5), ('max(1, 5, 3)', 5), ('min(4, 2)', 2), ('abs(-3.5)', 3.5), ('round(2.6)', 3),
    ('floor(2.9)', 2), ('ceil(2.1)', 3), ('radians(180)', math.pi), ('degrees(pi)', 180), ('cos(0)', 1), ('atan2(1, 1)', math.pi / 4),
    ('pi', math.pi),
])
def test_arithmetic_and_functions(text, expected):
    assert ev(text) == pytest.approx(expected)


def test_names_come_from_the_environment():
    assert ev('pad_width / 2 + gap', pad_width=80, gap=6) == 46
    assert ex.parse('a + b * a').names == frozenset({'a', 'b'})
    assert ex.parse('pi * r').names == frozenset({'r'})  # pi is a constant, not a name


def test_numbers_are_expressions_too():
    assert ev(5) == 5 and ev(2.5) == 2.5 and ev('  7 ') == 7


@pytest.mark.parametrize('bad', [
    '', '   ', '1 +', '(1', 'a.b', 'a[0]', '[1, 2]', '{1: 2}', 'lambda: 1', '__import__("os")', 'open("x")', 'x if y else z',
    '1 != 2', 'a is b', 'a and b', 'not a', '"text"', 'f(1)', 'sqrt(x=4)', '(1, 2)', 'a if', '1;2',
])
def test_anything_beyond_arithmetic_is_refused(bad):
    with pytest.raises(ex.ExprError):
        ex.parse(bad)


@pytest.mark.parametrize('text', ['0x10', '0b1', '0o7', '1_000'])
def test_only_decimal_numbers_are_read(text):
    with pytest.raises(ex.ExprError, match='Cannot read'):
        ex.parse(text)


def test_booleans_and_non_numbers_are_refused():
    for v in (True, None, [1], {}, float('nan'), float('inf')):
        with pytest.raises(ex.ExprError):
            ex.parse(v)


def test_very_long_or_deeply_nested_formulas_are_refused():
    with pytest.raises(ex.ExprError, match='too long'):
        ex.parse('1+' * 300 + '1')
    with pytest.raises(ex.ExprError, match='nested too deeply'):
        ex.parse('-' * 60 + '1')


@pytest.mark.parametrize('text, message', [('1 / 0', 'Division by zero'), ('1 // 0', 'Division by zero'), ('1 % 0', 'Division by zero'),
                                           ('(-8) ** 0.5', 'not a real number'), ('sqrt(-1)', 'sqrt'), ('10 ** 1000', 'too large'),
                                           ('9 ** 9 ** 9', 'too large')])
def test_evaluation_errors_are_reported_not_raised_as_python_errors(text, message):
    with pytest.raises(ex.ExprError, match=message):
        ev(text)


def test_unknown_name_is_reported_at_evaluation():
    with pytest.raises(ex.ExprError, match='Unknown name "zz"'):
        ev('zz + 1')
    with pytest.raises(ex.ExprError, match='Unknown name "print"'):
        ev('print')  # a bare name is only ever a variable, never a Python builtin


def test_python_source_matches_the_value():
    for text in ('a * 2 + sqrt(b) - -a', 'hypot(a, b) ** 2 / 3', 'max(a, b) % 5 + pi', 'cos(radians(a)) // 1'):
        e = ex.parse(text)
        env = {'a': 3.0, 'b': 16.0}
        assert eval(e.python(), {'math': math}, dict(env)) == pytest.approx(e.evaluate(env))  # noqa: S307 - our own source


def test_python_source_can_rename_names():
    assert ex.parse('a + b').python({'a': 'x_a'}) == '(x_a + b)'


def test_number_formatting_reads_back_exactly():
    for v in (0, 3, -2, 0.1, 1 / 3, 1e-9, 12345678.9, 2.5):
        assert float(ex.number(v)) == v
    assert ex.number(5.0) == '5'
