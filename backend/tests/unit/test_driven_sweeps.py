"""Driven modal frequency sweeps: a list, at most 25k points in total."""
import pytest

from backend.services.ansys_build import MAX_SWEEP_POINTS, BuildError, Builder


def _row(name, start, stop, points, kind='Interpolating'):
    return {'name': name, 'sweep_type': kind, 'start': start, 'stop': stop, 'points': points}


def test_several_sweeps():
    out = Builder.driven_sweeps({'sweeps': [_row('Coarse', 1, 10, 901), _row('Fine', 4.5, 5.5, 2001, 'Discrete')]})
    assert [(s['name'], s['sweep_type'], s['points']) for s in out] == [('Coarse', 'Interpolating', 901),
                                                                           ('Fine', 'Discrete', 2001)]


def test_total_points_capped():
    ok = [_row('A', 1, 2, 12500), _row('B', 2, 3, 12500)]
    assert sum(s['points'] for s in Builder.driven_sweeps({'sweeps': ok})) == MAX_SWEEP_POINTS
    with pytest.raises(BuildError, match='25000'):
        Builder.driven_sweeps({'sweeps': ok + [_row('C', 3, 4, 2)]})


def test_bad_sweeps():
    with pytest.raises(BuildError, match='named'):
        Builder.driven_sweeps({'sweeps': [_row('A', 1, 2, 10), _row('A', 2, 3, 10)]})
    with pytest.raises(BuildError, match='below'):
        Builder.driven_sweeps({'sweeps': [_row('A', 5, 4, 10)]})


def test_settings_before_the_sweep_list():
    (s,) = Builder.driven_sweeps({'sweep_type': 'Fast', 'sweep_start': 4, 'sweep_stop': 8, 'sweep_points': 401})
    assert s == {'name': 'Sweep', 'sweep_type': 'Fast', 'start': 4, 'stop': 8, 'points': 401, 'save_fields': False}
    assert Builder.driven_sweeps({}) == []


def test_old_results_of_rebuilt_designs_are_removed(tmp_path):
    from backend.services.ansys_build import _drop_results

    aedt = tmp_path / 'p.aedt'
    res = tmp_path / 'p.aedtresults'
    (res / 'HFSS_DrivenModal.results').mkdir(parents=True)
    (res / 'HFSS_DrivenModal.results' / 'x.profile').write_text('x')
    (res / 'HFSS_DrivenModal.asol').write_text('x')
    (res / 'Q3D.results').mkdir()
    _drop_results(aedt, ['HFSS_DrivenModal'], lambda m: None)
    assert not (res / 'HFSS_DrivenModal.results').exists() and not (res / 'HFSS_DrivenModal.asol').exists()
    assert (res / 'Q3D.results').exists()  # not rebuilt: kept


def test_a_sweep_needs_at_least_two_points():
    with pytest.raises(BuildError, match='needs at least 2 points'):
        Builder.driven_sweeps({'sweeps': [_row('A', 1, 2, 1)]})


def test_start_may_be_zero_but_not_negative_or_equal_to_stop():
    assert Builder.driven_sweeps({'sweeps': [_row('A', 0, 2, 5)]})[0]['start'] == 0
    for start, stop in ((-1, 2), (3, 3)):
        with pytest.raises(BuildError, match='start must be below'):
            Builder.driven_sweeps({'sweeps': [_row('A', start, stop, 5)]})
