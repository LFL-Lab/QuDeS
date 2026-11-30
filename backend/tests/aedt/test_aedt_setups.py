"""Real-AEDT: several setups in one driven design, each with its own sweeps - one, none, several.

Opt-in (graphical AEDT 2025 R2): pytest backend/tests/aedt -m aedt
"""
from __future__ import annotations

import pytest

import aedt_support as A

pytestmark = pytest.mark.aedt


def test_driven_setups_with_one_none_and_two_sweeps(build):
    from backend.services import ports

    d = A.cpw_to_pad()
    A.set_ports(d, [{**ports.propose(d, 'edge', [[0.05, -0.05], [0.05, 0.05]], layer=1), 'name': 'L_pad'}])
    one = [{'name': 'Wide', 'sweep_type': 'Interpolating', 'start': 1, 'stop': 10, 'points': 101}]
    two = [{'name': 'Low', 'sweep_type': 'Discrete', 'start': 4, 'stop': 5, 'points': 11},
           {'name': 'High', 'sweep_type': 'Fast', 'start': 6, 'stop': 7, 'points': 11}]
    s = A.base_settings('setups', sweeps=one,
                        more_setups=[{'setup_name': 'Coarse', 'solution_freq': 4, 'max_passes': 3, 'sweeps': []},
                                     {'setup_name': 'Fine', 'solution_freq': 6, 'sweeps': two}])
    b = build('setups', d, s)
    b.design_ok('drivenmodal')
    res = b.result['designs']['drivenmodal']
    assert [(x['setup'], x['sweeps']) for x in res['setups']] == [('Setup1', ['Wide']), ('Coarse', []),
                                                                   ('Fine', ['Low', 'High'])]
    with A.open_hfss(b.aedt, 'HFSS_DrivenModal') as app:
        assert sorted(app.setup_names) == ['Coarse', 'Fine', 'Setup1']
        sweeps = {name: sorted(app.get_sweeps(name)) for name in app.setup_names}
        assert sweeps == {'Setup1': ['Wide'], 'Coarse': [], 'Fine': ['High', 'Low']}, sweeps
        coarse = app.get_setup('Coarse')
        assert str(coarse.props['Frequency']).replace(' ', '') == '4GHz' and int(coarse.props['MaximumPasses']) == 3


def test_driven_terminal_ports_only_setup(build):
    """Driven Terminal with a wave port, a ports-only setup next to a full one: the ports-only one is solve type
    PortsOnly with no sweep (its sweep is left out), the full one keeps its sweep."""
    from backend.services import ports

    d = A.cpw_to_pad()
    wave = {**ports.propose(d, 'wave', [[-0.5, -0.005], [-0.5, 0.005]], layer=1), 'name': 'W1',
            'width_um': 150, 'height_um': 150}
    A.set_ports(d, [wave])  # ports only solves the wave ports' 2D problems: it needs a wave port
    s = A.base_settings('portsonly', drivenmodal=False)
    sweep = [{'name': 'Sw', 'sweep_type': 'Discrete', 'start': 4, 'stop': 6, 'points': 3}]
    s['driventerminal'] = {**s['drivenmodal'], 'enabled': True, 'design_name': 'HFSS_DrivenTerminal',
                           'port_reference': 'line_end', 'ports_only': True, 'sweeps': sweep,
                           'more_setups': [{'setup_name': 'Full', 'ports_only': False, 'sweeps': sweep}]}
    b = build('portsonly', d, s)
    b.design_ok('driventerminal')
    with A.open_hfss(b.aedt, 'HFSS_DrivenTerminal') as app:
        kinds = {n: app.get_setup(n).props.get('SolveType') for n in app.setup_names}
        assert kinds == {'Setup1': 'PortsOnly', 'Full': 'Single'}, kinds
        assert app.get_sweeps('Setup1') == [] and sorted(app.get_sweeps('Full')) == ['Sw']  # ports only: no sweep
