"""Schematic tab, scikit-rf engine: circuit solving (services/schematic/skrf/solve.py) against closed-form results.

The schematic becomes a scikit-rf Circuit: wired terminals are nodes, ground symbols are one node, ports are the
external ports ordered by number. Elements are checked against ABCD / analytic formulas (not against scikit-rf
itself); structural problems (floating terminals, parts no port can see, missing ports) are reported, not guessed.
"""
import math

import numpy as np
import pytest
import skrf as rf

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import solve

C0 = 299_792_458.0


def comp(cid, type_, **params):
    return {'id': cid, 'type': type_, 'x': 0, 'y': 0, 'rotation': 0, 'mirror': False,
            'params': {k: str(v) for k, v in params.items()}}


def wire(a, b, wid=None):
    a, b = a.split('.'), b.split('.')
    return {'id': wid or f'{a[0]}{a[1]}_{b[0]}{b[1]}',
            'a': {'component': a[0], 'terminal': a[1]}, 'b': {'component': b[0], 'terminal': b[1]}}


def doc(components, wires, start='1', stop='10', points='10', scale='linear', **substrate):
    return {'name': 't', 'components': components, 'wires': wires,
            'sweep': {'start': start, 'stop': stop, 'points': points, 'scale': scale},
            'substrate': {'h': '500', 'eps_r': '11.45', 't': '0', 'tand': '0', **substrate}}


def s_of(res, i, j):
    return np.array(res['s_re'][i][j]) + 1j * np.array(res['s_im'][i][j])


def abcd_s(a, b, c, d, z0=50.0):
    den = a + b / z0 + c * z0 + d
    return (a + b / z0 - c * z0 - d) / den, 2 / den


def rc_lowpass():
    return doc(
        [comp('P1', 'port', num=1), comp('P2', 'port', num=2), comp('R1', 'resistor', r=100),
         comp('C1', 'capacitor', c=1000), comp('G', 'ground')],
        [wire('P1.p', 'R1.1'), wire('R1.2', 'P2.p'), wire('R1.2', 'C1.1'), wire('C1.2', 'G.g')])


# ------------------------------------------------------------------ lumped elements, nodes, ground

def test_rc_lowpass_matches_the_abcd_result():
    res = solve.solve(rc_lowpass())
    assert res['ok'] and res['warnings'] == []
    for k, f in enumerate(res['freq_ghz']):
        y = 1j * 2 * math.pi * f * 1e9 * 1e-12  # 1000 fF, shunt after the series 100 ohm
        s11, s21 = abcd_s(1 + 100 * y, 100, y, 1)
        assert s_of(res, 0, 0)[k] == pytest.approx(s11, abs=1e-12)
        assert s_of(res, 1, 0)[k] == pytest.approx(s21, abs=1e-12)


def test_three_terminal_node_is_an_ideal_junction():
    # a T: P1 - node - (R1 to P2) and (R2 to ground); wired through a Node component
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('N1', 'node'), comp('R1', 'resistor', r=0),
             comp('R2', 'resistor', r=50), comp('G', 'ground')],
            [wire('P1.p', 'N1.n'), wire('N1.n', 'R1.1'), wire('R1.2', 'P2.p'), wire('N1.n', 'R2.1'), wire('R2.2', 'G.g')])
    res = solve.solve(d)
    # 50 ohm shunt at the junction of two 50 ohm ports: S11 = -1/3, S21 = 2/3
    assert s_of(res, 0, 0)[0] == pytest.approx(-1 / 3, abs=1e-12)
    assert s_of(res, 1, 0)[0] == pytest.approx(2 / 3, abs=1e-12)


def test_one_port_reflection_follows_the_port_impedance():
    d = doc([comp('P1', 'port', z0=75), comp('R1', 'resistor', r=25), comp('G', 'ground')],
            [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g')])
    res = solve.solve(d)
    assert res['ports'] == [{'id': 'P1', 'z0': 75.0}]
    assert s_of(res, 0, 0)[0] == pytest.approx((25 - 75) / (25 + 75), abs=1e-12)


def test_ports_are_ordered_by_their_number_not_by_drawing_order():
    parts = [comp('R1', 'resistor', r=100), comp('C1', 'capacitor', c=1000), comp('G', 'ground')]
    wires = [wire('P1.p', 'R1.1'), wire('R1.2', 'P2.p'), wire('R1.2', 'C1.1'), wire('C1.2', 'G.g')]
    a = solve.solve(doc([comp('P1', 'port', num=1), comp('P2', 'port', num=2)] + parts, wires))
    b = solve.solve(doc([comp('P1', 'port', num=2), comp('P2', 'port', num=1)] + parts, wires))
    assert [p['id'] for p in a['ports']] == ['P1', 'P2'] and [p['id'] for p in b['ports']] == ['P2', 'P1']
    assert s_of(b, 0, 0)[3] == pytest.approx(s_of(a, 1, 1)[3])
    assert s_of(b, 1, 0)[3] == pytest.approx(s_of(a, 0, 1)[3])


def test_unnumbered_ports_take_the_lowest_free_numbers():
    parts = [comp('R1', 'resistor', r=100)]
    res = solve.solve(doc([comp('A', 'port', num=2), comp('B', 'port'), comp('C', 'port')] + parts,
                          [wire('A.p', 'R1.1'), wire('R1.2', 'B.p'), wire('R1.2', 'C.p')]))
    assert [p['id'] for p in res['ports']] == ['B', 'A', 'C']


def test_inductor_series_resistance_and_capacitor_loss_tangent():
    d = doc([comp('P1', 'port'), comp('L1', 'inductor', l=5, rs=2), comp('G', 'ground')],
            [wire('P1.p', 'L1.1'), wire('L1.2', 'G.g')])
    f = solve.solve(d)['freq_ghz'][3] * 1e9
    z = 2 + 1j * 2 * math.pi * f * 5e-9
    assert s_of(solve.solve(d), 0, 0)[3] == pytest.approx((z - 50) / (z + 50), abs=1e-12)

    d = doc([comp('P1', 'port'), comp('C1', 'capacitor', c=200, tand=0.01), comp('G', 'ground')],
            [wire('P1.p', 'C1.1'), wire('C1.2', 'G.g')])
    w = 2 * math.pi * f
    z = 1 / (w * 200e-15 * (0.01 + 1j))
    assert s_of(solve.solve(d), 0, 0)[3] == pytest.approx((z - 50) / (z + 50), abs=1e-12)


# ------------------------------------------------------------------ Josephson junctions

from scipy import constants  # noqa: E402

PHI0 = constants.h / (2 * constants.e)


def junction_at_port(kind='jj', **params):
    return doc([comp('P1', 'port'), comp('J1', kind, **params), comp('G', 'ground')],
               [wire('P1.p', 'J1.1'), wire('J1.2', 'G.g')], start='1', stop='9', points='9')


def test_junction_is_lj_in_parallel_with_cj():
    res = solve.solve(junction_at_port(ic=30, cj=2))
    lj = PHI0 / (2 * math.pi * 30e-9)
    assert res['derived']['J1'][0]['label'] == 'Lj' and res['derived']['J1'][0]['value'] == pytest.approx(lj * 1e9)
    for k, f in enumerate(res['freq_ghz']):
        w = 2 * math.pi * f * 1e9
        z = 1 / (1j * w * 2e-15 + 1 / (1j * w * lj))
        assert s_of(res, 0, 0)[k] == pytest.approx((z - 50) / (z + 50), abs=1e-10)


def test_squid_inductance_follows_flux_and_asymmetry():
    def lj(**kw):
        return solve.junction_model(comp('S1', 'squid', **{'ic': 60, 'asym': 0, 'flux': 0, 'cj': 4, **kw}))[0]
    assert lj() == pytest.approx(PHI0 / (2 * math.pi * 60e-9))
    # symmetric loop at a quarter flux quantum: Ic drops by cos(pi/4)
    assert lj(flux=0.25) == pytest.approx(PHI0 / (2 * math.pi * 60e-9 * math.cos(math.pi / 4)))
    # asymmetry d keeps a floor of d * Ic_sum at half a flux quantum
    assert lj(flux=0.5, asym=0.3) == pytest.approx(PHI0 / (2 * math.pi * 60e-9 * 0.3))
    assert lj(flux=0.5) is None  # fully suppressed: no inductance


def test_squid_at_zero_critical_current_is_just_its_capacitance():
    res = solve.solve(junction_at_port('squid', ic=60, cj=4, flux=0.5))
    w = 2 * math.pi * res['freq_ghz'][2] * 1e9
    z = 1 / (1j * w * 4e-15)
    assert s_of(res, 0, 0)[2] == pytest.approx((z - 50) / (z + 50), abs=1e-10)
    assert res['derived']['J1'][0]['value'] is None


def test_junction_parameter_errors_name_the_component():
    with pytest.raises(SchematicError, match='J1 critical current') as err:
        solve.solve(junction_at_port(ic=0))
    assert err.value.component == 'J1'
    with pytest.raises(SchematicError, match='asymmetry'):
        solve.solve(junction_at_port('squid', asym=2))


# ------------------------------------------------------------------ transmission lines

def tline_between_ports(z0, length_mm, eps=1.0, loss=0):
    return doc([comp('P1', 'port'), comp('P2', 'port'), comp('T1', 'tline', z0=z0, length=length_mm * 1000, eps_eff=eps, loss=loss)],
               [wire('P1.p', 'T1.1'), wire('T1.2', 'P2.p')], start='1', stop='10', points='10')


def test_quarter_wave_transformer_between_unequal_impedances():
    length = C0 / 5e9 / 4 * 1e3  # mm, a quarter wave at 5 GHz in vacuum
    res = solve.solve(tline_between_ports(100, length))
    for k, f in enumerate(res['freq_ghz']):
        th = 2 * math.pi * f * 1e9 / C0 * length * 1e-3
        s11, s21 = abcd_s(math.cos(th), 1j * 100 * math.sin(th), 1j * math.sin(th) / 100, math.cos(th))
        assert s_of(res, 0, 0)[k] == pytest.approx(s11, abs=1e-12)
        assert s_of(res, 1, 0)[k] == pytest.approx(s21, abs=1e-12)
    i = res['freq_ghz'].index(5.0)
    assert abs(s_of(res, 0, 0)[i]) == pytest.approx(0.6)  # (200 - 50) / (200 + 50)
    info = {d['label']: d['value'] for d in res['derived']['T1']}
    assert info['λ/4 at'] == pytest.approx(5.0, rel=1e-9)


def test_matched_lossy_line_attenuates_by_its_loss():
    res = solve.solve(tline_between_ports(50, 100, eps=6.2, loss=10))  # 100 mm at 10 dB/m = 1 dB
    assert 20 * math.log10(abs(s_of(res, 1, 0)[0])) == pytest.approx(-1.0, abs=1e-9)
    assert abs(s_of(res, 0, 0)[0]) < 1e-12


def test_open_quarter_wave_stub_shorts_the_line_at_its_frequency():
    length = C0 / 5e9 / 4 / math.sqrt(6.2) * 1e3
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('N1', 'node'), comp('T1', 'tline', z0=50, length=length * 1000, eps_eff=6.2),
             comp('O1', 'open'), comp('R0', 'resistor', r=0)],
            [wire('P1.p', 'N1.n'), wire('N1.n', 'R0.1'), wire('R0.2', 'P2.p'), wire('N1.n', 'T1.1'), wire('T1.2', 'O1.o')],
            start='4', stop='6', points='5')
    res = solve.solve(d)
    i = res['freq_ghz'].index(5.0)
    assert abs(s_of(res, 1, 0)[i]) < 1e-9 and abs(s_of(res, 0, 0)[i]) == pytest.approx(1.0)
    assert abs(s_of(res, 1, 0)[0]) > 0.3  # away from resonance the stub lets signal through


def test_cpw_matches_its_own_media_model_and_reports_z0():
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('W1', 'cpw', w=10, s=6, length=5000)],
            [wire('P1.p', 'W1.1'), wire('W1.2', 'P2.p')], start='2', stop='6', points='5')
    res = solve.solve(d)
    media = rf.media.CPW(frequency=rf.Frequency.from_f([2e9, 4e9, 6e9], unit='hz'), w=10e-6, s=6e-6, h=500e-6, ep_r=11.45, t=None, rho=None)
    z0, eps = media.z0[1].real, media.ep_reff[1].real
    assert 45 < z0 < 56 and 5.8 < eps < 6.5  # a 10/6 CPW on silicon is close to 50 ohm
    info = {x['label']: x['value'] for x in res['derived']['W1']}
    assert info['Z0'] == pytest.approx(z0 * 1.0, rel=0.02)
    assert abs(s_of(res, 1, 0)[2]) == pytest.approx(1.0, abs=1e-3)  # superconducting: lossless


def test_cpw_thickness_and_substrate_change_the_impedance():
    def z0_of(**sub):
        d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('W1', 'cpw', w=10, s=6, length=1000)],
                [wire('P1.p', 'W1.1'), wire('W1.2', 'P2.p')], **sub)
        return {x['label']: x['value'] for x in solve.solve(d)['derived']['W1']}['Z0']
    assert z0_of(eps_r='3.8') > z0_of(eps_r='11.45') + 5   # lower permittivity: higher impedance
    assert z0_of(t='200') != z0_of(t='0')


def test_microstrip_line_solves():
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('M1', 'mline', w=300, length=2000)],
            [wire('P1.p', 'M1.1'), wire('M1.2', 'P2.p')])
    res = solve.solve(d)
    assert 40 < {x['label']: x['value'] for x in res['derived']['M1']}['Z0'] < 70
    assert abs(s_of(res, 1, 0)[0]) == pytest.approx(1.0, abs=1e-3)


# ------------------------------------------------------------------ Touchstone blocks

def write_touchstone(tmp_path, ports=2, f0=1e9, f1=12e9, n=23):
    f = rf.Frequency.from_f(np.linspace(f0, f1, n), unit='hz')
    w = 2 * math.pi * f.f
    s = np.zeros((n, ports, ports), dtype=complex)
    y = 1j * w * 1e-12                      # a series 1 pF between the two ports
    d = 1 + 100 * y
    s[:, 0, 0] = s[:, 1, 1] = 1 / d
    s[:, 0, 1] = s[:, 1, 0] = 100 * y / d
    path = tmp_path / f'block.s{ports}p'
    rf.Network(frequency=f, s=s, z0=50).write_touchstone(str(path.with_suffix('')), write_z0=False)
    return path


def test_touchstone_block_reproduces_its_file(tmp_path):
    path = write_touchstone(tmp_path)
    info = solve.touchstone_info(str(path))
    assert info['nports'] == 2 and info['f_start_ghz'] == pytest.approx(1.0) and info['f_stop_ghz'] == pytest.approx(12.0)
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('X1', 'touchstone', path=path, nports=2)],
            [wire('P1.p', 'X1.1'), wire('X1.2', 'P2.p')], start='2', stop='9', points='8')
    res = solve.solve(d)
    k = 3
    w = 2 * math.pi * res['freq_ghz'][k] * 1e9
    y = 1j * w * 1e-12
    assert s_of(res, 1, 0)[k] == pytest.approx(100 * y / (1 + 100 * y), abs=2e-4)


def test_the_touchstone_cache_is_bounded_by_bytes_and_shared_between_threads(tmp_path, monkeypatch):
    import threading

    monkeypatch.setattr(solve, '_touchstone', {})
    monkeypatch.setattr(solve, '_touchstone_bytes', {})
    paths = []
    for i in range(4):
        (tmp_path / str(i)).mkdir()
        paths.append(write_touchstone(tmp_path / str(i)))
    one = solve._network_bytes(solve._read_touchstone(paths[0]))
    assert one > 0 and solve._read_touchstone(paths[0]) is solve._read_touchstone(paths[0])  # parsed once
    monkeypatch.setattr(solve, 'TOUCHSTONE_CACHE_BYTES', int(2.5 * one))  # room for two
    errors = []

    def read(p):
        try:
            for _ in range(5):
                solve._read_touchstone(p)
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=read, args=(p,)) for p in paths for _ in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors and len(solve._touchstone) <= 2
    assert sum(solve._touchstone_bytes.values()) <= solve.TOUCHSTONE_CACHE_BYTES
    monkeypatch.setattr(solve, 'TOUCHSTONE_CACHE_BYTES', one // 2)  # a network bigger than the whole budget
    solve._touchstone.clear()
    solve._touchstone_bytes.clear()
    assert solve._read_touchstone(paths[1]).nports == 2 and not solve._touchstone


def test_touchstone_sweep_outside_the_file_is_refused(tmp_path):
    path = write_touchstone(tmp_path)
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('X1', 'touchstone', path=path, nports=2)],
            [wire('P1.p', 'X1.1'), wire('X1.2', 'P2.p')], start='0.5', stop='9', points='8')
    with pytest.raises(SchematicError, match=r'covers 1-12 GHz') as err:
        solve.solve(d)
    assert err.value.component == 'X1'


def test_touchstone_errors(tmp_path):
    path = write_touchstone(tmp_path)
    base = [comp('P1', 'port'), comp('P2', 'port')]
    wires = [wire('P1.p', 'X1.1'), wire('X1.2', 'P2.p')]
    with pytest.raises(SchematicError, match='no Touchstone file'):
        solve.solve(doc(base + [comp('X1', 'touchstone', path='', nports=2)], wires))
    with pytest.raises(SchematicError, match='not found'):
        solve.solve(doc(base + [comp('X1', 'touchstone', path=tmp_path / 'nope.s2p', nports=2)], wires))
    with pytest.raises(SchematicError, match='has 2 ports but the block has 3'):
        solve.solve(doc(base + [comp('X1', 'touchstone', path=path, nports=3)], wires))
    with pytest.raises(SchematicError, match='not found'):
        solve.touchstone_info(str(tmp_path / 'nope.s2p'))


# ------------------------------------------------------------------ structure and errors

def test_unwired_terminal_is_open_and_says_so():
    d = doc([comp('P1', 'port'), comp('P2', 'port'), comp('R1', 'resistor', r=100), comp('R2', 'resistor', r=50)],
            [wire('P1.p', 'R1.1'), wire('R1.2', 'P2.p'), wire('R1.2', 'R2.1')])
    res = solve.solve(d)
    assert res['warnings'] == ['R2 terminal 2 is not connected, so it is treated as an open circuit']
    # an open stub resistor carries no current: same as R1 alone
    assert s_of(res, 1, 0)[0] == pytest.approx(2 * 50 / (100 + 100), abs=1e-12)


def test_parts_no_port_can_see_are_ignored_with_a_warning():
    d = doc([comp('P1', 'port'), comp('R1', 'resistor', r=100), comp('R9', 'resistor', r=1), comp('C9', 'capacitor'),
             comp('G', 'ground')],
            [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g'), wire('R9.1', 'C9.1'), wire('R9.2', 'G.g'), wire('C9.2', 'G.g')])
    res = solve.solve(d)
    assert sorted(res['warnings']) == ['C9 is not connected to any port, so it was ignored',
                                       'R9 is not connected to any port, so it was ignored']
    assert s_of(res, 0, 0)[0] == pytest.approx((100 - 50) / (100 + 50), abs=1e-12)


@pytest.mark.parametrize('components, wires, message', [
    ([comp('R1', 'resistor')], [], 'at least one port'),
    ([comp('P1', 'port'), comp('R1', 'resistor')], [wire('R1.1', 'R1.2')], 'Port P1 is not connected'),
    ([comp('P1', 'port'), comp('P2', 'port')], [wire('P1.p', 'P2.p')], 'wired directly together'),
    ([comp('P1', 'port', num=1), comp('P2', 'port', num=1), comp('R1', 'resistor')],
     [wire('P1.p', 'R1.1'), wire('R1.2', 'P2.p')], 'both port 1'),
    ([comp('P1', 'port', num='x'), comp('R1', 'resistor'), comp('G', 'ground')],
     [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g')], 'whole number'),
    ([comp('P1', 'port'), comp('R1', 'resistor', r='lots'), comp('G', 'ground')],
     [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g')], 'R1 resistance'),
    ([comp('P1', 'port', z0=0), comp('R1', 'resistor'), comp('G', 'ground')],
     [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g')], 'P1 impedance must be positive'),
    ([comp('P1', 'port'), comp('W', 'cpw', w=0), comp('G', 'ground')],
     [wire('P1.p', 'W.1'), wire('W.2', 'G.g')], 'W center width must be positive'),
])
def test_structural_errors(components, wires, message):
    with pytest.raises(SchematicError, match=message):
        solve.solve(doc(components, wires))


@pytest.mark.parametrize('kw, message', [
    ({'start': '0'}, 'above 0 Hz'),
    ({'start': '5', 'stop': '5'}, 'above its start'),
    ({'points': '0'}, 'at least 1 point'),
    ({'start': 'fast'}, 'Sweep start'),
])
def test_sweep_errors(kw, message):
    d = rc_lowpass()
    d['sweep'].update(kw)
    with pytest.raises(SchematicError, match=message):
        solve.solve(d)


def test_log_sweep_and_single_point():
    d = rc_lowpass()
    d['sweep'] = {'start': '1', 'stop': '100', 'points': '3', 'scale': 'log'}
    assert solve.solve(d)['freq_ghz'] == pytest.approx([1, 10, 100])
    d['sweep'] = {'start': '5', 'stop': '5', 'points': '1', 'scale': 'linear'}
    assert solve.solve(d)['freq_ghz'] == [5.0]


def test_result_is_json_ready_and_shaped_ports_by_ports_by_points():
    import json
    res = solve.solve(rc_lowpass())
    json.dumps(res)
    assert len(res['s_re']) == 2 and len(res['s_re'][0]) == 2 and len(res['s_re'][0][0]) == len(res['freq_ghz']) == 10
