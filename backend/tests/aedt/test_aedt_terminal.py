"""Real-AEDT: HFSS Driven Terminal - the driven model in a Terminal design, its ports terminals that refer to a
conductor (the ground across the gap; for a junction, the metal its line ends on).

Opt-in (graphical AEDT 2025 R2): pytest backend/tests/aedt -m aedt
"""
from __future__ import annotations

import pytest

import aedt_support as A

pytestmark = pytest.mark.aedt


def _terminal_settings(project: str, **dt) -> dict:
    s = A.base_settings(project, drivenmodal=False,
                        junctions=[{'key': 'jj/J1', 'lj': '10nH', 'cj': '0fF', 'rj': ''}])
    s['driventerminal'] = {**s['drivenmodal'], 'enabled': True, 'design_name': 'HFSS_DrivenTerminal',
                           'port_reference': 'line_end', 'junction_freq': 5, **dt}
    return s


def test_driven_terminal_ports_and_junction_are_terminals(build):
    """A wave port at the chip edge, a lumped port from the pad to ground and a drawn junction as a port: each is
    a terminal port of a Terminal design with one terminal (<port>_T1), referring to the ground."""
    from backend.services import ports

    d = A.cpw_to_pad()
    A.add_wire_junction(d, name='J1', pos=(0, 0.06), points=((0, 0.03), (0, 0.11)))  # pad -> ground across the gap
    wave = {**ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]], layer=1), 'name': 'W1',
            'width_um': 150, 'height_um': 150}
    edge = {**ports.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]], layer=1), 'name': 'L_pad'}
    A.set_ports(d, [wave, edge])
    b = build('terminal', d, _terminal_settings('terminal'))
    b.design_ok('driventerminal')
    res = b.result['designs']['driventerminal']
    assert res['ports'] == ['W1', 'L_pad'], res
    assert 'JJport1: terminal, reference' in b.log
    assert 'no metal at the end of its line' not in b.log, b.log[-3000:]
    assert 'could not set its' not in b.log, b.log[-3000:]
    with A.open_hfss(b.aedt, 'HFSS_DrivenTerminal') as app:
        assert 'Terminal' in str(app.solution_type), app.solution_type
        excitations = list(app.excitation_names or [])
        for port in ('W1', 'L_pad', 'JJport1'):
            assert f'{port}_T1' in excitations, excitations
        # the junction's j w Lj at 5 GHz (10 nH: 314.16 ohm), on its port and its terminal
        d = app.odesign
        for server, prop in (('BoundarySetup:JJport1', 'Impedance'),
                             ('BoundarySetup:JJport1_T1', 'Terminal Renormalizing Impedance')):
            value = str(d.GetPropertyValue('HfssTab', server, prop))
            assert '314.159' in value and 'i' in value, (server, value)


def test_terminal_wave_port_across_a_ground_band_has_one_terminal(build):
    """A ground band of two divisions on the CPW, reaching the port's face: it is imprinted on the plane, which
    stays one body - its faces meshed by mesh_<object>_ground_lvl1 / lvl2 - so the wave port's reference is the
    plane and the CPW trace its one terminal (W1_T1); no strip of the band is a terminal of its own (AEDT then
    stops: 'Terminals ... touch or overlap each other')."""
    from backend.services import mesh_rules, ports

    d = A.cpw_to_pad()
    (rule,) = mesh_rules.propose(d, [0])  # the CPW trace
    d['mesh_rules'] = mesh_rules.normalize([{**rule, 'id': 'm1', 'name': 'mesh1', 'band': True,
                                             'band_steps': [{'width_um': 5}, {'width_um': 10}]}], d)
    wave = {**ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]], layer=1), 'name': 'W1',
            'width_um': 150, 'height_um': 150}
    A.set_ports(d, [wave])
    b = build('termbands', d, _terminal_settings('termbands'))
    b.design_ok('driventerminal')
    with A.open_hfss(b.aedt, 'HFSS_DrivenTerminal') as app:
        names = app.modeler.object_names
        assert not any('_ground_lvl' in n or '_band' in n for n in names), names
        ops = A.mesh_ops(app)
        levels = {k: v for k, v in ops.items() if '_ground_lvl' in k}
        assert any(k.endswith('_ground_lvl1') for k in levels) and any('_ground_lvl2' in k for k in levels), sorted(ops)
        assert all(v.get('Faces') for v in levels.values()), levels
        excitations = list(app.excitation_names or [])
        assert [e for e in excitations if e.startswith('W1_')] == ['W1_T1'], excitations
        assert app.validate_simple()
