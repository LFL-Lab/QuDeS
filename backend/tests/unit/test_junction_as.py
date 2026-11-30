"""Each drawn junction is a lumped excitation port or an RLC boundary ("As").

Junction point field `as`: 'port' | 'rlc' | None. None (the default) follows the Driven Modal setting
`junction_mode`; a value overrides it for that junction only, so ports and RLC
boundaries can be mixed in one driven-modal design. Eigenmode ignores `as`:
its junctions are always RLC.

Pipeline: junctions.normalize validates it -> layout()/geometry() carry it to
each junction (both arms of a SQUID) -> the GDS summary lists it per junction
-> ansys_build.import_junctions(app, default) decides per junction
(`j['as'] or default`), logs one line per mode used, and the driven-modal
"no ports" warning / touchstone port count only count junctions that are ports.
"""
import pytest
from test_ansys_build_designs import _builder
from test_ansys_build_junctions import _jj, _row, _setup
from test_junction_layout import WIRE, _base, _with

from backend.services import junctions as jj
from backend.services.gds_export import build_library


def _norm(**kw):
    return jj.normalize({'wires': [WIRE], 'points': [{'id': 'p1', 'name': 'J', 'wire': 'w1', 'pos': [0, 0.15], 'length_um': 2, **kw}]},
                        _base())[1][0]


# --- normalize ------------------------------------------------------

def test_as_defaults_to_none_for_points_without_it():
    assert _norm()['as'] is None


@pytest.mark.parametrize('value', ['port', 'rlc', None])
def test_as_is_kept(value):
    assert _norm(**{'as': value})['as'] == value


@pytest.mark.parametrize('value', ['lumped', 'PORT', 1, True, ''])
def test_any_other_as_is_an_error(value):
    with pytest.raises(jj.JunctionError, match="'as'") as err:
        _norm(**{'as': value})
    assert 'null' in str(err.value) and 'empty' not in str(err.value)


def test_a_junction_circuit_with_an_empty_as_follows_the_default():
    from test_junction_circuits import SQ

    (circuit,) = jj.normalize_circuits([{**SQ, 'as': ''}], _base())
    assert circuit['as'] is None


# --- layout / geometry / GDS summary -----------------------------------------------

def test_layout_and_geometry_carry_as_to_every_junction_and_both_squid_arms():
    d = _with([{'id': 'p1', 'name': 'A', 'wire': 'w1', 'pos': [0, 0.13], 'as': 'rlc'},
               {'id': 'p2', 'name': 'B', 'wire': 'w1', 'pos': [0, 0.17], 'kind': 'squid_sym', 'as': 'port'},
               {'id': 'p3', 'name': 'C', 'wire': 'w1', 'pos': [0, 0.20]}])
    got = {j['name']: j['as'] for j in jj.layout(d)['junctions']}
    assert got == {'A': 'rlc', 'B_a': 'port', 'B_b': 'port', 'C': None}
    assert {j['name']: j['as'] for j in jj.geometry(d, 1000.0)['junctions']} == got


def test_gds_summary_lists_as_per_junction():
    d = _with([{'id': 'p1', 'name': 'A', 'wire': 'w1', 'pos': [0, 0.13], 'as': 'rlc'},
               {'id': 'p2', 'name': 'B', 'wire': 'w1', 'pos': [0, 0.17], 'as': 'port'},
               {'id': 'p3', 'name': 'C', 'wire': 'w1', 'pos': [0, 0.20]}])
    _, summary = build_library(d, {'ground_as_metal': True, 'junction_layer': 14})
    assert {j['key']: j['as'] for j in summary['junctions']} == {'jj/A': 'rlc', 'jj/B': 'port', 'jj/C': None}


# --- ansys_build: mixing in one design ---------------------------------------------

def _mixed(default, as_values, n=None):
    n = n or len(as_values)
    jjs = [_jj(i + 1, (100 * i, 0), **({'as': a} if a is not None else {})) for i, a in enumerate(as_values)]
    sheets = [(100 * i - 5, -5, 100 * i + 5, 5) for i in range(n)]
    b, app, logs = _setup(jjs, sheets, rows=[_row(i + 1) for i in range(n)])
    b.settings['drivenmodal'] = {'solution_freq': 5}
    out = b.import_junctions(app, default)
    return b, app, logs, out


def test_a_port_and_an_rlc_junction_share_one_design():
    b, app, logs, out = _mixed('port', ['rlc', None, 'port'])
    # J1 rlc (own), J2 follows the default (port), J3 port.
    assert [p.name for p in app.ports] == ['JJport2', 'JJport3']
    assert [c.args[0] for c in app.world.find('boundary.update') if c.args[0].startswith('RLC')] == ['RLC_JJ1']
    assert [o['mode'] for o in out] == ['rlc', 'port', 'port']
    assert [name for _, name in [(p, p.name) for p, _ in b._renorm]] == ['JJport2', 'JJport3']
    assert '  1 junction(s) as lumped RLC' in logs and '  2 junction(s) as lumped ports' in logs


def test_junctions_without_as_follow_the_default():
    for default, expect in (('port', 'ports'), ('rlc', 'RLC')):
        _, app, logs, out = _mixed(default, [None, None])
        assert {o['mode'] for o in out} == {'port' if default == 'port' else 'rlc'}
        assert len([ln for ln in logs if 'junction(s) as' in ln]) == 1
        assert any(expect in ln for ln in logs)


def test_an_override_wins_over_either_default():
    _, app, _, out = _mixed('rlc', ['port', 'rlc'])
    assert [o['mode'] for o in out] == ['port', 'rlc'] and [p.name for p in app.ports] == ['JJport1']


def test_port_junctions_keep_their_complex_impedance_when_mixed():
    b, app, _, _ = _mixed('rlc', ['port', 'rlc'])
    assert app.ports[0].props['Impedance'] == '0+314.159265359j ohm'
    assert [imp for _, imp in b._renorm] == ['0+314.159265359j ohm']


def test_eigenmode_ignores_as(monkeypatch, tmp_path):
    world, b, _ = _builder(monkeypatch, tmp_path, 'eigenmode', junctions=True)
    b.gds['junctions'][0]['as'] = 'port'
    res = b.build_eigenmode('p')
    assert not world.find('lumped_port') and world.find('assign_lumped_rlc_to_sheet')
    assert [j['mode'] for j in res['junctions']] == ['rlc']


# --- driven modal: warnings and touchstone port count -----------------------------

def test_driven_no_ports_warning_counts_junctions_that_are_ports(monkeypatch, tmp_path):
    msg = 'Driven modal design has no ports - it will not produce S-parameters.'
    _, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', junctions=True, junction_mode='rlc')
    b.gds['junctions'][0]['as'] = 'port'
    b.build_drivenmodal('p')
    assert msg not in b.warnings
    _, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', junctions=True, junction_mode='port')
    b.gds['junctions'][0]['as'] = 'rlc'
    b.build_drivenmodal('p')
    assert msg in b.warnings


def test_driven_touchstone_counts_only_junctions_that_are_ports(monkeypatch, tmp_path):
    _, b, _ = _builder(monkeypatch, tmp_path, 'drivenmodal', run=True, junctions=True, junction_mode='rlc')
    b.gds['junctions'][0]['as'] = 'port'
    res = b.build_drivenmodal('p')
    assert res['touchstone'].endswith('.s1p')
