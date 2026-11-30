"""Which parameters of a library component the Design tab can edit (services/layout/common.py): those with a plain default - a
number, a flag, text, a pair of numbers. Specs of other components, cross-sections and layers keep their defaults, and an
enum member (a layer such as M1_DRAW, an int underneath) is not a number to type into."""
import enum

from backend.services.layout.common import coerce_params, editable_params
import pytest


class Layer(enum.IntEnum):
    M1_DRAW = 1


class Mode(str, enum.Enum):
    FAST = 'fast'


def component(length: float = 10.0, count: int = 3, flag: bool = True, name: str = 'x', size: tuple = (1.0, 2.0),
              layer: Layer = Layer.M1_DRAW, mode: Mode = Mode.FAST, spec=None, other=object(), *args, **kwargs):
    return None


def test_plain_defaults_are_editable_and_everything_else_is_not():
    params = {p['name']: p for p in editable_params(component)}
    assert {n: p['type'] for n, p in params.items()} == {'length': 'number', 'count': 'integer', 'flag': 'boolean', 'name': 'string', 'size': 'pair'}
    assert params['size']['default'] == [1.0, 2.0]


def test_a_flag_is_not_an_integer_and_an_int_is_not_a_number():
    params = {p['name']: p['type'] for p in editable_params(component)}
    assert params['flag'] == 'boolean' and params['count'] == 'integer' and params['length'] == 'number'


def test_parameters_without_a_default_are_skipped():
    def f(required, optional=2.0):
        return None

    assert [p['name'] for p in editable_params(f)] == ['optional']


def test_values_from_the_ui_are_converted_to_call_arguments():
    out = coerce_params(component, {'length': '12.5', 'count': 4.0, 'flag': 0, 'name': 5, 'size': [3, 4]})
    assert out == {'length': 12.5, 'count': 4, 'flag': False, 'name': '5', 'size': (3.0, 4.0)}
    assert isinstance(out['count'], int) and isinstance(out['size'], tuple)


@pytest.mark.parametrize('bad', [{'nope': 1}, {'layer': 2}, {'size': [1]}, {'size': 'ab'}])
def test_unknown_or_malformed_parameters_are_refused(bad):
    with pytest.raises(ValueError):
        coerce_params(component, bad)
