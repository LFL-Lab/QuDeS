"""Schematic tab, scikit-rf engine: a part no port can see is ignored with a warning, and its values are not checked -
a bad value on it does not stop the solve (services/schematic/skrf/solve.py build). A part a port does see still
stops the solve on a bad value, naming it."""
import numpy as np
import pytest

from backend.services.schematic.common import SchematicError
from backend.services.schematic.skrf import document, solve
from test_schematic_skrf_solve import comp, doc, s_of, wire


def _with_stray(stray):
    """P1 - R1 (100 ohm) - ground, and `stray` wired to ground only, which no port can see."""
    return doc([comp('P1', 'port'), comp('R1', 'resistor', r=100), stray, comp('G', 'ground')],
               [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g'), wire(f'{stray["id"]}.1', 'G.g')])


@pytest.mark.parametrize('stray', [
    comp('R9', 'resistor', r=-5),
    comp('R9', 'resistor', r='not a number'),
    comp('C9', 'capacitor', c=0),
    comp('T9', 'touchstone', path='D:/no/such/file.s2p'),
], ids=['negative', 'not a number', 'zero capacitor', 'missing touchstone'])
def test_a_bad_value_on_an_ignored_part_does_not_stop_the_solve(stray):
    res = solve.solve(_with_stray(stray))
    assert res['warnings'] == [f'{stray["id"]} is not connected to any port, so it was ignored']
    assert s_of(res, 0, 0)[0] == pytest.approx((100 - 50) / (100 + 50), abs=1e-12)


def test_a_bad_value_on_a_part_a_port_sees_still_stops_the_solve():
    d = doc([comp('P1', 'port'), comp('R1', 'resistor', r=-5), comp('G', 'ground')], [wire('P1.p', 'R1.1'), wire('R1.2', 'G.g')])
    with pytest.raises(SchematicError) as err:
        solve.solve(d)
    assert err.value.component == 'R1'


def test_probing_ignores_a_bad_value_out_of_sight_too():
    d = document.normalize(_with_stray(comp('R9', 'resistor', r=-5)))
    built = solve.build(d, solve.frequency(d), probes=[('R1', '1')])
    assert np.allclose(solve.external_s(built)[:, 0, 0], (100 / 3 - 50) / (100 / 3 + 50))
    assert built.warnings == ['R9 is not connected to any port, so it was ignored']
