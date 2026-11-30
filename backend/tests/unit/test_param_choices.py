"""Options that take one of a few values are drop-downs in the Design tab (type 'choice' with its choices): Metal's text flags
'True' / 'False' (subtract, helper, ...), Metal's cap_style, and gdsfactory / gdswell parameters typed Literal[...]."""
from typing import Literal, Optional

import pytest

from backend.services.layout.common import _literal_choices, editable_params


def test_literal_parameters_offer_their_values():
    def cell(port_type: Literal['electrical', 'optical'] = 'electrical', name: str = 'x', flag: bool = False):
        """A test cell."""
    params = {p['name']: p for p in editable_params(cell)}
    assert params['port_type'] == {'name': 'port_type', 'type': 'choice', 'choices': ['electrical', 'optical'], 'default': 'electrical'}
    assert params['name']['type'] == 'string' and params['flag']['type'] == 'boolean'
    assert _literal_choices(Optional[Literal['a', 'b']]) == ['a', 'b']
    assert _literal_choices("Literal['p', 'q']") == ['p', 'q']
    assert _literal_choices(str) is None


def test_metal_text_flags_and_cap_style_are_choices():
    metal = pytest.importorskip('backend.services.layout.engine_metal')
    lib = {e['name']: e for e in metal.library()}
    rect = {p['name']: p for p in lib['Rectangle']['params']}
    assert rect['subtract'] == {'name': 'subtract', 'type': 'choice', 'choices': ['True', 'False'], 'default': 'False'}
    assert rect['helper']['type'] == 'choice' and rect['width']['type'] == 'string'
    caps = [p for e in lib.values() for p in e['params'] if p['name'] == 'cap_style']
    assert caps and all(p['type'] == 'choice' and p['choices'] == ['round', 'flat', 'square'] for p in caps)
