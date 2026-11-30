"""Capacitance matrix convergence check, every entry with the diagonal (fake AEDT report data)."""
from backend.services.ansys_build import Builder


class _Data:
    def __init__(self, series):
        self.series = series

    def GetSweepValues(self, name):  # noqa: N802 - AEDT API name
        return [float(i + 1) for i in range(len(next(iter(self.series.values()))))]

    def GetRealDataValues(self, expr, si):  # noqa: N802
        return self.series[expr]


class _App:
    def __init__(self, series):
        data = _Data(series)
        report = type('R', (), {'GetSolutionDataPerVariation': lambda self, *a: [data]})()
        self.odesign = type('D', (), {'GetModule': lambda self, name: report})()


def _builder():
    logs = []
    b = Builder({'design': {'units': 'mm', 'shapes': []}, 'settings': {'model': {}}, 'paths': {}}, logs.append)
    return b, logs


SETUP = {'setup_name': 'Setup1', 'percent_error': 0.05, 'min_converged': 2, 'max_passes': 50, 'cap_units': 'fF'}


def test_every_entry_converged():
    fF = 1e-15
    series = {
        'C(a,b)': [-10.0 * fF, -10.5 * fF, -10.501 * fF, -10.5015 * fF],
        'C(a,c)': [-2.0 * fF, -2.1 * fF, -2.1001 * fF, -2.1001 * fF],
        'C(b,c)': [-0.5 * fF, -0.52 * fF, -0.52001 * fF, -0.520015 * fF],
        **{f'C({n},{n})': [50 * fF, 51 * fF, 51.001 * fF, 51.0011 * fF] for n in 'abc'},
    }
    b, logs = _builder()
    rep = b.matrix_convergence(_App(series), SETUP, ['a', 'b', 'c'])
    assert rep['all_converged'] and rep['n_converged'] == 6 and rep['n_total'] == 6
    assert rep['pass_numbers'] == [1, 2, 3, 4] and len(rep['elements'][0]['values']) == 4
    assert rep['passes'] == 4 and not rep['hit_max_passes']
    assert abs(rep['elements'][0]['value']) > 0
    assert not b.warnings


def test_one_element_not_converged_is_reported_worst_first():
    fF = 1e-15
    series = {
        'C(a,b)': [-10 * fF, -10.2 * fF, -10.2001 * fF, -10.2001 * fF],
        # Converged on the last step only - the 2-step window catches it.
        'C(a,c)': [-2 * fF, -2.1 * fF, -2.3 * fF, -2.3 * fF],
        'C(b,c)': [-0.5 * fF, -0.5 * fF, -0.5 * fF, -0.5 * fF],
        **{f'C({n},{n})': [50 * fF] * 4 for n in 'abc'},
    }
    b, logs = _builder()
    rep = b.matrix_convergence(_App(series), SETUP, ['a', 'b', 'c'])
    assert not rep['all_converged'] and rep['n_converged'] == 5
    worst = rep['elements'][0]
    assert worst['nets'] == ['a', 'c'] and not worst['converged']
    assert abs(worst['delta_percent'] - (0.2 / 2.3 * 100)) < 1e-9
    assert any('C(a,c)' in w for w in b.warnings)


def test_single_pass_is_not_checkable():
    b, _ = _builder()
    rep = b.matrix_convergence(_App({'C(a,b)': [-1e-15], 'C(a,a)': [5e-15], 'C(b,b)': [5e-15]}), SETUP, ['a', 'b'])
    assert rep['checkable'] is False and rep['all_converged'] is False


def test_the_diagonal_is_checked_too():
    """A net's total capacitance still moving fails the check though every coupling has settled."""
    fF = 1e-15
    series = {'C(a,b)': [-5 * fF] * 4, 'C(a,a)': [50 * fF, 52 * fF, 53 * fF, 54 * fF], 'C(b,b)': [40 * fF] * 4}
    b, _ = _builder()
    rep = b.matrix_convergence(_App(series), SETUP, ['a', 'b'])
    assert not rep['all_converged'] and rep['elements'][0]['nets'] == ['a', 'a']


def test_one_net_has_its_diagonal_to_check_and_no_target_means_q3ds_own_1_percent():
    fF = 1e-15
    b, _ = _builder()
    rep = b.matrix_convergence(_App({'C(a,a)': [50 * fF, 50.01 * fF, 50.011 * fF]}),
                               {**SETUP, 'percent_error': None, 'min_converged': 1}, ['a'])
    assert rep['target_percent'] == 1.0 and rep['all_converged'] and rep['n_total'] == 1
