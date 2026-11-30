"""Schematic tab, scikit-rf engine: solving (services/schematic/skrf/solve.py) - the checks and failure paths that
test_schematic_skrf_solve.py does not reach.

- The substrate (used when the sheet has a transmission line) is read in its display units: height > 0, relative
  permittivity >= 1, thickness and loss tangent not negative.
- A free-space line needs a positive permeability; a delayed load, like a load, is passive (|Γ0| <= 1).
- build(doc, freq, probes=[(component, terminal)]) solves the circuit seen from those terminals instead of the ports: the
  sheet's ports are then terminated in their impedance (an unwired one is fine), and a probe on a terminal that does
  not exist is refused. Terminations with nothing wired to them are left alone.
- A circuit scikit-rf cannot solve, or whose S-parameters are not finite, is a SchematicError with a plain reason.
- Read-out values of lines / junctions that cannot be computed are left out rather than failing the solve.
- touchstone_info(path) describes a Touchstone file for placing a block: missing, unreadable and too many ports
  (more than MAX_BLOCK_PORTS) are refused.
"""
import numpy as np
import pytest
import skrf as rf

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import catalog, document, solve


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def wire(a, b, wid=None):
    a, b = a.split('.'), b.split('.')
    return {'id': wid or f'{a[0]}{a[1]}_{b[0]}{b[1]}',
            'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def doc(components, wires, **substrate):
    return {'name': 't', 'components': components, 'wires': wires,
            'sweep': {'start': '1', 'stop': '10', 'points': '5', 'scale': 'linear'},
            'substrate': {'h': '500', 'eps_r': '11.45', 't': '0', 'tand': '0', **substrate}}


def through(middle, **substrate):
    """P1 - middle - P2."""
    return doc([comp('P1', 'port', num=1), comp('P2', 'port', num=2), middle],
               [wire('P1.p', f'{middle["id"]}.1'), wire(f'{middle["id"]}.2', 'P2.p')], **substrate)


# --- substrate --------------------------------------------------------------------------------------------------------

@pytest.mark.parametrize('substrate, message', [
    ({'eps_r': 'high'}, "Substrate relative permittivity: cannot read 'high'"),
    ({'h': '0'}, 'height must be positive, permittivity at least 1'),
    ({'eps_r': '0.5'}, 'permittivity at least 1'),
    ({'t': '-1'}, 'thickness and loss tangent not negative'),
    ({'tand': '-0.01'}, 'thickness and loss tangent not negative'),
])
def test_a_substrate_that_makes_no_sense_is_refused(substrate, message):
    d = document.normalize(through(comp('T1', 'tline'), **substrate))
    with pytest.raises(SchematicError, match=message):
        solve.substrate(d)


def test_an_unreadable_substrate_height_names_the_field_once():
    d = document.normalize(through(comp('T1', 'tline'), h='thick'))
    with pytest.raises(SchematicError, match="^Substrate height: cannot read 'thick'"):
        solve.substrate(d)


def test_the_substrate_is_read_in_si_units():
    # height in um, metal thickness in nm
    sub = solve.substrate(document.normalize(through(comp('T1', 'tline'), h='250', t='200', tand='1e-4')))
    assert sub == pytest.approx({'h': 250e-6, 'eps_r': 11.45, 't': 0.2e-6, 'tand': 1e-4})


# --- elements ---------------------------------------------------------------------------------------------------------

def test_free_space_needs_a_positive_permeability():
    with pytest.raises(SchematicError, match='FS1 relative permeability must be positive') as err:
        solve.solve(through(comp('FS1', 'freespace', ur=0)))
    assert err.value.component == 'FS1'


def test_a_free_space_section_between_50_ohm_ports_reflects_part_of_the_wave():
    res = solve.solve(through(comp('FS1', 'freespace', length=1)))  # 377 ohm medium between 50 ohm ports: reflects
    s21 = np.abs(np.array(res['s_re'][1][0]) + 1j * np.array(res['s_im'][1][0]))
    assert np.all(s21 < 1) and np.all(s21 > 0.1)


def test_a_delayed_load_must_be_passive():
    d = doc([comp('P1', 'port'), comp('DL1', 'delay_load', gamma='0.9+0.9j', length=100)], [wire('P1.p', 'DL1.t')])
    with pytest.raises(SchematicError, match='DL1: a passive load has \\|Γ0\\| of at most 1'):
        solve.solve(d)


def test_a_delayed_load_reflects_its_gamma_turned_by_the_line():
    d = doc([comp('P1', 'port'), comp('DL1', 'delay_load', gamma='0.5', length=0)], [wire('P1.p', 'DL1.t')])
    res = solve.solve(d)
    assert np.allclose(res['s_re'][0][0], 0.5) and np.allclose(res['s_im'][0][0], 0.0, atol=1e-12)


# --- probes and structure ---------------------------------------------------------------------------------------------

def probed():
    return document.normalize(doc(
        [comp('P1', 'port', num=1), comp('P2', 'port', num=2), comp('R1', 'resistor', r=100), comp('G', 'ground'),
         comp('O1', 'open')],
        [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g')]))


def test_probing_a_terminal_solves_the_circuit_seen_from_it():
    d = probed()
    built = solve.build(d, solve.frequency(d), probes=[('R1', '1')])
    s = solve.external_s(built)
    # seen from R1.1: 100 ohm to ground in parallel with port P1's 50 ohm termination = 33.3 ohm, against 50 ohm
    assert np.allclose(s[:, 0, 0], (100 / 3 - 50) / (100 / 3 + 50))
    assert built.external == ['_probe0'] and built.z0 == {'_probe0': solve.REF_Z0}
    assert not any('P2' in w for w in built.warnings)  # the unwired port P2 is simply terminated


def test_a_probe_on_a_terminal_that_does_not_exist_is_refused():
    d = probed()
    with pytest.raises(SchematicError, match="R1 has no terminal '3'") as err:
        solve.build(d, solve.frequency(d), probes=[('R1', '3')])
    assert err.value.component == 'R1'


def test_probes_with_nothing_connected_are_reported():
    d = probed()
    # O1 left out of the circuit (omit), so its terminal is probed with nothing else on it
    with pytest.raises(SchematicError, match='Nothing is connected to the probed terminals'):
        solve.build(d, solve.frequency(d), probes=[('O1', 'o')], omit='O1')


def test_an_unwired_termination_is_left_alone():
    res = solve.solve(doc([comp('P1', 'port'), comp('R1', 'resistor', r=50), comp('G', 'ground'), comp('S1', 'short')],
                          [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g')]))
    assert res['ok'] and res['warnings'] == ['S1 is not connected to any port, so it was ignored']
    assert np.allclose(res['s_re'][0][0], 0.0)


class _Unsolvable(solve.Circuit):
    error = np.linalg.LinAlgError('singular matrix')

    def __init__(self, connections):  # noqa: D107 - scikit-rf's Circuit, failing as it does on a singular circuit
        raise self.error


@pytest.mark.parametrize('error, message', [
    (np.linalg.LinAlgError('singular matrix'), r'cannot be solved \(for example a loop made only of ideal shorts\)'),
    (ValueError('shapes do not match'), 'The circuit cannot be solved: shapes do not match'),
    (KeyError('port'), "The circuit cannot be solved: 'port'"),
])
def test_a_circuit_scikit_rf_cannot_solve_is_explained(monkeypatch, error, message):
    monkeypatch.setattr(_Unsolvable, 'error', error)
    monkeypatch.setattr(solve, 'Circuit', _Unsolvable)
    with pytest.raises(SchematicError, match=message):
        solve.solve(through(comp('R1', 'resistor', r=10)))


def test_s_parameters_that_are_not_finite_are_refused(monkeypatch):
    monkeypatch.setattr(solve, 'external_s', lambda built: np.full((5, 2, 2), np.nan))
    with pytest.raises(SchematicError, match='no finite solution'):
        solve.solve(through(comp('R1', 'resistor', r=10)))


def test_a_read_out_that_cannot_be_computed_is_left_out(monkeypatch):
    def broken(c, freq, sub):
        raise SchematicError('no read-out')

    monkeypatch.setattr(solve, 'derived', broken)
    res = solve.solve(through(comp('T1', 'tline')))
    assert res['ok'] and res['derived'] == {}  # the solve itself went through


# --- Touchstone files -------------------------------------------------------------------------------------------------

def write_touchstone(folder, ports=2):
    f = rf.Frequency(1, 12, 12, 'GHz')
    s = np.zeros((12, ports, ports), complex)
    for i in range(ports):
        s[:, i, (i + 1) % ports] = 0.9
    path = folder / f'block.s{ports}p'
    rf.Network(frequency=f, s=s, z0=50).write_touchstone(str(path.with_suffix('')), write_z0=False)
    return path


def test_touchstone_info_describes_a_file(tmp_path):
    info = solve.touchstone_info(str(write_touchstone(tmp_path, 3)))
    assert (info['name'], info['nports'], info['points']) == ('block', 3, 12)
    assert (info['f_start_ghz'], info['f_stop_ghz']) == pytest.approx((1.0, 12.0))


def test_an_unreadable_touchstone_file_is_refused(tmp_path):
    bad = tmp_path / 'bad.s2p'
    bad.write_text('this is not touchstone\n1 2 3\n', encoding='utf-8')
    with pytest.raises(SchematicError, match='Could not read bad.s2p'):
        solve.touchstone_info(str(bad))
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('X1', 'touchstone', path=bad, nports=2)],
            [wire('P1.p', 'X1.1'), wire('X1.2', 'P2.p')])
    with pytest.raises(SchematicError, match='X1: could not read bad.s2p') as err:
        solve.solve(d)
    assert err.value.component == 'X1'


def test_a_file_with_more_ports_than_a_block_can_have_is_refused(tmp_path, monkeypatch):
    path = write_touchstone(tmp_path, 3)
    monkeypatch.setattr(catalog, 'MAX_BLOCK_PORTS', 2)
    with pytest.raises(SchematicError, match='block.s3p has 3 ports; the block supports up to 2'):
        solve.touchstone_info(str(path))
