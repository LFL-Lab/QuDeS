"""Schematic tab: reading typed quantities (services/schematic/units.py).

A parameter has a display unit (nH, um, GHz...). A bare number is read in that unit; an explicit suffix overrides it;
the result is SI.
"""
import pytest

from backend.services.schematic.units import QuantityError, parse_complex, parse_quantity, split_unit


@pytest.mark.parametrize('text, unit, expected', [('50 ohm', 'ohm', 50.0), ('50 Ω', 'ohm', 50.0), ('2 kohm', 'ohm', 2000.0),
                                                  ('3 GHz', 'Hz', 3e9)])
def test_an_ohm_is_typed_as_a_word_or_a_sign(text, unit, expected):
    assert parse_quantity(text, unit) == pytest.approx(expected)


def test_the_ohm_sign_is_not_a_base_unit_of_its_own():
    from backend.services.schematic import units

    assert 'Ω' not in units._BASES


@pytest.mark.parametrize('text, unit, expected', [
    ('10', 'nH', 10e-9),
    ('10nH', 'nH', 10e-9),
    ('0.01uH', 'nH', 10e-9),
    ('10n', 'H', 10e-9),
    ('4 fF', 'fF', 4e-15),
    ('1.5pF', 'fF', 1.5e-12),
    ('5e-12', 'F', 5e-12),
    ('50', 'ohm', 50.0),
    ('1k', 'ohm', 1000.0),
    ('1kΩ', 'ohm', 1000.0),
    ('2.2 Mohm', 'ohm', 2.2e6),
    ('10', 'um', 10e-6),
    ('2mm', 'um', 2e-3),
    ('3m', 'um', 3.0),            # a bare "m" is meters, not milli
    ('5', 'GHz', 5e9),
    ('5G', 'GHz', 5e9),
    ('500 MHz', 'GHz', 500e6),
    ('4ghz', 'GHz', 4e9),         # RF people type lower case and mean giga
    ('30', 'nA', 30e-9),
    ('0.5', '', 0.5),
    ('3', 'dB/m', 3.0),
])
def test_reads_numbers_in_the_display_unit(text, unit, expected):
    assert parse_quantity(text, unit) == pytest.approx(expected, rel=1e-12)


def test_plain_numbers_are_taken_in_the_display_unit():
    assert parse_quantity(2.5, 'fF') == pytest.approx(2.5e-15)


@pytest.mark.parametrize('text, unit', [('abc', 'nH'), ('', 'nH'), ('10 parsec', 'um'), ('3x', ''), ('1e999', 'um'), ('10pF', 'nH')])
def test_rejects_what_it_cannot_read(text, unit):
    with pytest.raises(QuantityError):
        parse_quantity(text, unit, 'thing')


def test_error_names_the_field():
    with pytest.raises(QuantityError, match='R1 resistance'):
        parse_quantity('oops', 'ohm', 'R1 resistance')


def test_split_unit():
    assert split_unit('nH') == (1e-9, 'H')
    assert split_unit('ohm') == (1.0, 'ohm')
    assert split_unit('GHz') == (1e9, 'Hz')
    assert split_unit('dB/m') == (1.0, None)
    assert split_unit('') == (1.0, None)


@pytest.mark.parametrize('text, unit, expected', [
    ('0.02', 'S', 0.02),
    ('5mS', 'S', 5e-3),
    ('280', 'nH/m', 280e-9),
    ('90pF/m', 'pF/m', 90e-12),
    ('0.1 ohm/m', 'ohm/m', 0.1),
    ('58e6', 'S/m', 58e6),
    ('0.91', 'mm', 0.91e-3),
    ('20mm', 'mm', 0.02),
    ('-3', 'dB', -3.0),
    ('180', 'deg', 180.0),
])
def test_reads_the_units_of_the_media_parameters(text, unit, expected):
    assert parse_quantity(text, unit) == pytest.approx(expected, rel=1e-12)


def test_split_unit_knows_per_length_units():
    assert split_unit('nH/m') == (1e-9, 'H/m')
    assert split_unit('S/m') == (1.0, 'S/m')
    assert split_unit('mS') == (1e-3, 'S')
    assert split_unit('dB') == (1.0, None) and split_unit('deg') == (1.0, None)


@pytest.mark.parametrize('text, expected', [
    ('0.5', 0.5),
    ('-0.25', -0.25),
    ('0.3+0.4j', 0.3 + 0.4j),
    ('0.3 - 0.4 i', 0.3 - 0.4j),
    ('j', 1j),
    ('-j', -1j),
    ('1e-2j', 0.01j),
    (0.5, 0.5),
])
def test_reads_real_and_complex_numbers(text, expected):
    assert parse_complex(text) == pytest.approx(expected)


@pytest.mark.parametrize('text', ['', 'half', '1+2', 'nan', 'inf', 'infj', True])
def test_rejects_what_is_not_a_number(text):
    with pytest.raises(QuantityError, match='gamma'):
        parse_complex(text, 'gamma')
