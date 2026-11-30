"""Junctions as lumped ports get the junction's complex impedance, not 50 ohm.

Driven modal, "Junctions as: Lumped ports": every junction sheet becomes a
lumped port JJport<i>. Its impedance is the junction's parallel Lj || Cj || Rj
at the setup's solution frequency (services/junction_impedance.py), written in
AEDT's form "R+Xj ohm":
  - on the port itself (its Impedance property, via the port object because
    pyaedt's lumped_port() can only write a real "<n>ohm"), and
  - as the renormalization impedance of every mode, set later in
    port_post_processing() (the port is still created with renormalize=False);
  - the log says what it is and where it came from.
Without a solution frequency (or with unusable values) the port stays 50 ohm,
the latter with a warning. The lumped-RLC mode makes no ports at all.
"""
import math

import pytest
from fake_aedt import FakeApp
from test_ansys_build_junctions import _jj, _row, _setup

from backend.services.junction_impedance import impedance_text, junction_impedance


def _with_freq(b, ghz=5):
    b.settings['drivenmodal'] = {'solution_freq': ghz}
    return b


def _port_mode(rows, freq=5, n=1):
    jjs = [_jj(i + 1, (100 * i, 0)) for i in range(n)]
    sheets = [(100 * i - 5, -5, 100 * i + 5, 5) for i in range(n)]
    b, app, logs = _setup(jjs, sheets, rows=rows)
    if freq is not None:
        _with_freq(b, freq)
    b.import_junctions(app, 'port')
    return b, app, logs


def _jjport(app, i=1):
    return next(p for p in app.ports if p.name == f'JJport{i}')


def test_the_port_gets_the_complex_impedance_of_lj_cj_rj():
    """10 nH || 2 fF || 1 kOhm at 5 GHz = 93.144 + j290.634 ohm, on the port's Impedance
    property (and the port is updated), not 50 ohm."""
    b, app, _ = _port_mode([_row(1, lj='10nH', cj='2fF', rj='1kOhm')])
    z = impedance_text(junction_impedance('10nH', '2fF', '1kOhm', 5))
    assert z == '93.143985964+290.634106469j ohm'
    assert _jjport(app).props['Impedance'] == z
    ups = [c for c in app.world.find('boundary.update') if c.args[0] == 'JJport1']
    assert len(ups) == 1 and ups[0]['props']['Impedance'] == z
    (lp,) = app.world.find('lumped_port')
    assert lp['renormalize'] is False and lp['impedance'] == 50  # created plain; the complex value is set after


def test_the_renormalization_impedance_is_the_same_complex_value():
    b, app, _ = _port_mode([_row(1, lj='10nH', cj='2fF', rj='1kOhm')])
    assert [(p.name, imp) for p, imp in b._renorm] == [('JJport1', '93.143985964+290.634106469j ohm')]
    b.port_post_processing(app)
    port = _jjport(app)
    assert port.props['RenormalizeAllTerminals'] is True
    assert port.props['Modes']['Mode1']['RenormImp'] == '93.143985964+290.634106469j ohm'
    assert port.props['Impedance'] == '93.143985964+290.634106469j ohm'  # still there after the renormalization update


def test_an_ideal_inductor_is_a_pure_reactance_port():
    """Lj only (Cj = 0 fF, no Rj): Z = j w Lj = j314.159 ohm at 5 GHz."""
    _, app, _ = _port_mode([_row(1)])
    assert _jjport(app).props['Impedance'] == '0+314.159265359j ohm'


def test_the_solution_frequency_sets_the_reactance():
    _, app5, _ = _port_mode([_row(1)], freq=5)
    _, app2, _ = _port_mode([_row(1)], freq=2.5)
    assert _jjport(app5).props['Impedance'] == '0+314.159265359j ohm'
    assert _jjport(app2).props['Impedance'] == '0+157.079632679j ohm'


def test_each_junction_uses_its_own_row():
    _, app, _ = _port_mode([_row(1, lj='10nH'), _row(2, lj='20nH', rj='500ohm')], n=2)
    assert _jjport(app, 1).props['Impedance'] == '0+314.159265359j ohm'
    z2 = junction_impedance('20nH', '0fF', '500ohm', 5)
    assert _jjport(app, 2).props['Impedance'] == impedance_text(z2)
    assert z2.real > 0 and z2.imag > 0


def test_the_log_says_where_the_impedance_comes_from():
    _, _, logs = _port_mode([_row(1, lj='10nH', cj='2fF', rj='1kOhm')])
    assert '  JJport1: impedance 93.143985964+290.634106469j ohm (Lj 10nH || Cj 2fF || Rj 1kOhm at 5 GHz)' in logs
    _, _, logs = _port_mode([_row(1)])
    assert '  JJport1: impedance 0+314.159265359j ohm (Lj 10nH || Cj 0fF at 5 GHz)' in logs


def _port_mode_with(settings, rows=None, freq=5):
    """Like _port_mode, but with extra driven-modal settings (junction_freq)."""
    jjs = [_jj(1, (0, 0))]
    b, app, logs = _setup(jjs, [(-5, -5, 5, 5)], rows=rows or [_row(1)])
    b.settings['drivenmodal'] = {'solution_freq': freq, **settings}
    b.import_junctions(app, 'port')
    return b, app, logs


def test_the_junction_frequency_setting_is_used_instead_of_the_solution_frequency():
    """The mesh (solution) frequency is often set above anything the chip sees; "Junction port impedance at"
    sets the frequency the port impedance is evaluated at: 2.5 GHz -> j157.08 ohm even though the solution
    frequency is 20 GHz. The log says which frequency was used."""
    b, app, logs = _port_mode_with({'junction_freq': 2.5}, freq=20)
    assert _jjport(app).props['Impedance'] == '0+157.079632679j ohm'
    assert [imp for _, imp in b._renorm] == ['0+157.079632679j ohm']  # renormalization uses it too
    assert '  JJport1: impedance 0+157.079632679j ohm (Lj 10nH || Cj 0fF at 2.5 GHz, junction frequency)' in logs
    assert b.warnings == []


def test_a_blank_junction_frequency_keeps_using_the_solution_frequency():
    for blank in (None, '', '  '):
        _, app, logs = _port_mode_with({'junction_freq': blank}, freq=5)
        assert _jjport(app).props['Impedance'] == '0+314.159265359j ohm'
        assert '  JJport1: impedance 0+314.159265359j ohm (Lj 10nH || Cj 0fF at 5 GHz)' in logs


def test_the_junction_frequency_may_be_typed_as_text():
    """The settings panel can hand over a string."""
    _, app, _ = _port_mode_with({'junction_freq': '2.5'}, freq=20)
    assert _jjport(app).props['Impedance'] == '0+157.079632679j ohm'


def test_an_unusable_junction_frequency_warns_and_falls_back_to_the_solution_frequency():
    for bad in (0, -3, 'fast'):
        b, app, _ = _port_mode_with({'junction_freq': bad}, freq=5)
        assert _jjport(app).props['Impedance'] == '0+314.159265359j ohm'
        assert len(b.warnings) == 1 and 'Junction port impedance at' in b.warnings[0]
        assert 'using the solution frequency' in b.warnings[0]


def test_the_junction_frequency_alone_is_enough():
    """No solution frequency at all, but a junction frequency: the port still gets its impedance."""
    b, app, _ = _setup([_jj(1, (0, 0))], [(-5, -5, 5, 5)], rows=[_row(1)])
    b.settings['drivenmodal'] = {'junction_freq': 5}
    b.import_junctions(app, 'port')
    assert _jjport(app).props['Impedance'] == '0+314.159265359j ohm'


def test_without_a_solution_frequency_the_port_stays_50_ohm():
    """No driven-modal settings (callers that pass no driven-modal settings): nothing to evaluate at."""
    b, app, _ = _port_mode([_row(1)], freq=None)
    assert 'Impedance' not in _jjport(app).props
    assert [(p.name, imp) for p, imp in b._renorm] == [('JJport1', 50)]


def test_unusable_values_keep_50_ohm_and_warn():
    for row, why in [(_row(1, lj='ten nH'), 'cannot read'), (_row(1, rj='0ohm'), 'Rj must be positive'),
                     (_row(1, lj='0nH'), 'would be an open')]:  # 0 nH is no inductor: with no Cj or Rj, nothing
        b, app, _ = _port_mode([row])
        assert 'Impedance' not in _jjport(app).props
        assert [imp for _, imp in b._renorm] == [50]
        assert len(b.warnings) == 1 and 'JJport1' in b.warnings[0] and why in b.warnings[0]
        assert 'stays 50 ohm' in b.warnings[0]


def test_a_junction_at_lc_resonance_is_an_open_so_it_keeps_50_ohm_with_a_warning():
    f0_ghz = 1 / (2 * math.pi * math.sqrt(10e-9 * 100e-15)) / 1e9  # 10 nH and 100 fF resonate at 5.033 GHz
    b, app, _ = _port_mode([_row(1, lj='10nH', cj='100fF')], freq=f0_ghz)
    assert 'Impedance' not in _jjport(app).props and 'resonant' in b.warnings[0]


def test_rlc_mode_makes_no_ports():
    b, app, _ = _setup([_jj(1, (0, 0))], [(-5, -5, 5, 5)], rows=[_row(1, lj='12nH', cj='2fF', rj='1kOhm')])
    _with_freq(b)
    b.import_junctions(app, 'rlc')
    assert not app.world.find('lumped_port') and b._renorm == []


def test_real_renormalization_values_still_work_for_other_ports():
    """renorm_later takes a number (ohm) or ready AEDT text; wave / drawn lumped ports keep passing numbers."""
    app = FakeApp()
    b, _ = _setup([], [], rows=[])[0], None
    port = app.lumped_port(name='P', impedance=50)
    port2 = app.lumped_port(name='Q', impedance=50)
    b.renorm_later(port, 25)
    b.renorm_later(port2, '10+5j ohm')
    b.port_post_processing(app)
    assert port.props['Modes']['Mode1']['RenormImp'] == '25ohm'
    assert port2.props['Modes']['Mode1']['RenormImp'] == '10+5j ohm'
