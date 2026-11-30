"""Impedance of a junction drawn as a lumped port (services/junction_impedance.py).

A junction port gets the junction's own impedance - Lj || Cj || Rj at the
driven setup's solution frequency - instead of a fixed 50 ohm:

    Y = 1/(j w Lj) + j w Cj + 1/Rj,   Z = 1/Y,   w = 2 pi f

Cj = 0 means no capacitor, an empty Rj no resistor. The result is complex and
is written for AEDT as "R+Xj ohm" (the one complex form AEDT 2025 R2 accepts
without parse errors; "R+X*j" and "R+X*I" are rejected there).
"""
import math

import pytest

from backend.services.junction_impedance import (
    impedance_text, junction_impedance, parallel_rlc_impedance, parse_quantity,
)


# ---------------------------------------------------------------- quantities


@pytest.mark.parametrize('text, base, expected', [
    ('10nH', 'H', 10e-9), ('10 nH', 'H', 10e-9), ('1uH', 'H', 1e-6), ('1µH', 'H', 1e-6), ('1μH', 'H', 1e-6),
    ('250pH', 'H', 250e-12), ('2mH', 'H', 2e-3), ('3H', 'H', 3.0), ('10n', 'H', 10e-9), ('1e-8', 'H', 1e-8),
    ('2fF', 'F', 2e-15), ('0fF', 'F', 0.0), ('1.5 pF', 'F', 1.5e-12), ('3aF', 'F', 3e-18), ('1F', 'F', 1.0),
    ('50ohm', 'ohm', 50.0), ('50 Ohm', 'ohm', 50.0), ('1kOhm', 'ohm', 1e3), ('1kohm', 'ohm', 1e3),
    ('2Mohm', 'ohm', 2e6), ('2megohm', 'ohm', 2e6), ('5mohm', 'ohm', 5e-3), ('1k', 'ohm', 1e3), ('75', 'ohm', 75.0),
    ('100Ω', 'ohm', 100.0), ('1kΩ', 'ohm', 1e3),
])
def test_parse_quantity(text, base, expected):
    assert parse_quantity(text, base) == pytest.approx(expected)


def test_m_and_M_differ_like_in_ansys():
    """Lower-case m is milli, capital M is mega (as AEDT reads them)."""
    assert parse_quantity('1mohm', 'ohm') == pytest.approx(1e-3)
    assert parse_quantity('1Mohm', 'ohm') == pytest.approx(1e6)


@pytest.mark.parametrize('text, base', [('abc', 'H'), ('', 'H'), ('10xH', 'H'), ('nH', 'H'), ('1..2nH', 'H'), (None, 'F')])
def test_unreadable_quantities_are_a_value_error(text, base):
    with pytest.raises(ValueError, match='cannot read'):
        parse_quantity(text, base)


# ---------------------------------------------------------------- the circuit


def test_an_ideal_inductor_is_pure_reactance():
    """10 nH at 5 GHz: X = w L = 314.159 ohm, no real part."""
    z = parallel_rlc_impedance(10e-9, 0.0, None, 5e9)
    assert z.real == pytest.approx(0, abs=1e-9) and z.imag == pytest.approx(2 * math.pi * 5e9 * 10e-9)


def test_capacitor_in_parallel_raises_the_reactance_below_resonance():
    """Lj || Cj below resonance is inductive and larger than w L alone:
    1/Y = 1/(1/(wL) - wC)  ->  10 nH || 2 fF at 5 GHz = j320.485."""
    z = parallel_rlc_impedance(10e-9, 2e-15, None, 5e9)
    assert z.real == pytest.approx(0, abs=1e-9) and z.imag == pytest.approx(320.485393, abs=1e-5)


def test_resistor_in_parallel_gives_a_real_part():
    """10 nH || 2 fF || 1 kOhm at 5 GHz, worked out by hand:
    Y = 1e-3 + j(-3.18310e-3 + 6.28319e-5) = 1e-3 - j3.12027e-3 -> Z = 93.1440 + j290.634."""
    z = parallel_rlc_impedance(10e-9, 2e-15, 1e3, 5e9)
    assert z.real == pytest.approx(93.14399, abs=1e-4) and z.imag == pytest.approx(290.63411, abs=1e-4)
    assert z.real > 0  # passive


def test_frequency_dependence_follows_the_inductor():
    z1 = parallel_rlc_impedance(10e-9, 0.0, None, 1e9)
    z2 = parallel_rlc_impedance(10e-9, 0.0, None, 2e9)
    assert z2.imag == pytest.approx(2 * z1.imag)


def test_above_resonance_it_is_capacitive():
    """100 fF || 10 nH resonates at 5.03 GHz; at 6 GHz the net susceptance is capacitive -> negative X."""
    assert parallel_rlc_impedance(10e-9, 100e-15, None, 6e9).imag < 0


def test_lossless_lc_exactly_at_resonance_is_an_open():
    f0 = 1 / (2 * math.pi * math.sqrt(10e-9 * 100e-15))
    with pytest.raises(ValueError, match='resonant'):
        parallel_rlc_impedance(10e-9, 100e-15, None, f0)
    # ... but a resistor keeps it finite: all of Y is 1/R.
    assert parallel_rlc_impedance(10e-9, 100e-15, 1e3, f0).real == pytest.approx(1e3, rel=1e-6)


@pytest.mark.parametrize('args, msg', [
    ((0.0, 0.0, None, 5e9), 'Lj must be positive'), ((-1e-9, 0.0, None, 5e9), 'Lj must be positive'),
    ((10e-9, -1e-15, None, 5e9), 'Cj cannot be negative'), ((10e-9, 0.0, 0.0, 5e9), 'Rj must be positive'),
    ((10e-9, 0.0, -5.0, 5e9), 'Rj must be positive'), ((10e-9, 0.0, None, 0.0), 'frequency must be positive'),
])
def test_nonsense_inputs_are_a_value_error(args, msg):
    with pytest.raises(ValueError, match=msg):
        parallel_rlc_impedance(*args)


def test_junction_impedance_reads_the_settings_strings():
    """The settings rows as typed: units, spaces, empty Cj / Rj fall back to 0 fF / no resistor, GHz; an empty (or 0)
    Lj is no inductor - Rj alone is a plain resistor (a 50 ohm termination) - and nothing at all is an open."""
    z = junction_impedance('10 nH', '2fF', '1 kOhm', 5)
    assert z.real == pytest.approx(93.14399, abs=1e-4) and z.imag == pytest.approx(290.63411, abs=1e-4)
    assert junction_impedance('10nH', '', '', 5).imag == pytest.approx(314.159265, abs=1e-5)
    assert junction_impedance('', '0fF', '50ohm', 5) == pytest.approx(50)
    assert junction_impedance('0nH', None, '0.05kOhm', 5) == pytest.approx(50)
    with pytest.raises(ValueError, match='would be an open'):
        junction_impedance(None, None, None, 5)
    with pytest.raises(ValueError, match='cannot read'):
        junction_impedance('ten nH', '0fF', '', 5)


# ---------------------------------------------------------------- AEDT text


@pytest.mark.parametrize('z, text', [
    (complex(50, 10), '50+10j ohm'),
    (complex(0, 314.159265359), '0+314.159265359j ohm'),
    (complex(93.14398596, 290.63410647), '93.14398596+290.63410647j ohm'),
    (complex(12.5, -3.25), '12.5-3.25j ohm'),
    (complex(-1e-15, 314.159), '0+314.159j ohm'),  # rounding noise in the real part
    (complex(0.001, 24092.781350256), '0.001+24092.781350256j ohm'),
    (complex(2e-6, 5e-6), '0.000002+0.000005j ohm'),  # never an exponent: AEDT's parser need not accept 2e-06j
    (complex(1e6, 2.5e6), '1000000+2500000j ohm'),
])
def test_impedance_text_is_r_plus_xj_ohm_without_exponents(z, text):
    assert impedance_text(z) == text


def test_the_text_round_trips():
    z = junction_impedance('12nH', '2fF', '5kOhm', 4.7)
    body = impedance_text(z).removesuffix('j ohm')
    sign = '+' if '+' in body else '-'
    re_s, im_s = body.split(sign)
    assert complex(float(re_s), float(im_s) * (1 if sign == '+' else -1)) == pytest.approx(z, rel=1e-8)
