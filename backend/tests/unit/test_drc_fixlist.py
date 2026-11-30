"""A design's DRC history and fix list (services/drc_runs.py): every check recorded beside the design, violations followed
from run to run (open / fixed / new), Save result filling in the recorded run."""
import json
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from backend.services import drc_runs


def marker(rule, x, y, size=0.002, severity='error', **more):
    return {'rule': rule, 'severity': severity, 'bbox': [x, y, x + size, y + size], **more}


def result(*markers, truncated=False, skipped=(), deck_hash='v1', unit='mm'):
    rules = sorted({m['rule'] for m in markers} | set(skipped))
    errors = sum(m['severity'] == 'error' for m in markers)
    return {'markers': list(markers), 'counts': {'error': errors, 'warning': len(markers) - errors},
            'rules': [{'id': r, 'severity': 'error', 'count': sum(m['rule'] == r for m in markers),
                       'skipped': 'no layer' if r in skipped else None} for r in rules],
            'truncated': truncated, 'deck_hash': deck_hash, 'unit': unit}


@pytest.fixture
def clock(monkeypatch):
    """Each record a second after the last (the run folders are named by the second)."""
    t = {'now': datetime(2026, 11, 20, 14, 0, 0)}

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            t['now'] += timedelta(seconds=1)
            return t['now']
    monkeypatch.setattr(drc_runs, 'datetime', Clock)


def runs(tmp_path, *results, ruleset='lab'):
    for r in results:
        drc_runs.record(str(tmp_path), 'chip', ruleset, r)
    return drc_runs.fix_list(str(tmp_path), 'chip', ruleset)


def test_a_check_is_recorded_beside_the_design_with_only_its_result(tmp_path, clock):
    out = drc_runs.record(str(tmp_path), 'chip', 'lab', result(marker('W.1', 0, 0)))
    folder = Path(out['folder'])
    assert folder.parent == tmp_path / 'drc' and folder.name.startswith('chip_DRC_2026-11-20_14-00-')
    assert sorted(p.name for p in folder.iterdir()) == ['result.json', 'run.json']
    run = json.loads((folder / 'run.json').read_text())
    assert run['full'] is False and run['ruleset'] == 'lab' and run['errors'] == 1 and 'reproduce' not in run
    [h] = drc_runs.history(str(tmp_path), 'chip')
    assert h['id'] == folder.name and h['full'] is False


def test_an_unsaved_design_has_no_history(tmp_path):
    with pytest.raises(drc_runs.SaveError, match='Save the design first'):
        drc_runs.record('', 'chip', 'lab', result())


def test_a_fixed_violation_is_ticked_off_and_one_still_there_stays_open(tmp_path, clock):
    first = result(marker('W.1', 0, 0), marker('S.2', 1, 1), marker('S.2', 2, 2))
    second = result(marker('W.1', 0.001, 0), marker('S.2', 2, 2))  # W.1 moved 1 um: the same one; S.2 at (1, 1) gone
    fl = runs(tmp_path, first, second)
    assert fl['counts'] == {'total': 3, 'open': 2, 'waived': 0, 'fixed': 1, 'new': 0}
    fixed = [it for it in fl['items'] if it['status'] == 'fixed']
    assert [(it['rule'], it['bbox'][0]) for it in fixed] == [('S.2', 1)]
    assert fixed[0]['fixed_in'] == fl['latest']['id'] and fixed[0]['marker'] is None
    w = next(it for it in fl['items'] if it['rule'] == 'W.1')
    assert w['status'] == 'open' and w['marker'] == 0 and w['bbox'][0] == 0.001  # where it is now


def test_a_violation_that_moved_further_than_the_tolerance_is_another_one(tmp_path, clock):
    fl = runs(tmp_path, result(marker('W.1', 0, 0)), result(marker('W.1', 0.02, 0)))  # 20 um away
    assert fl['counts'] == {'total': 2, 'open': 1, 'waived': 0, 'fixed': 1, 'new': 1}


def test_a_violation_found_later_is_new_and_open_ones_come_first(tmp_path, clock):
    fl = runs(tmp_path, result(marker('W.1', 0, 0)), result(), result(marker('A.1', 3, 3, severity='warning')))
    assert [(it['rule'], it['status'], it['new']) for it in fl['items']] == [('A.1', 'open', True), ('W.1', 'fixed', False)]


def test_a_violation_that_comes_back_is_open_again(tmp_path, clock):
    fl = runs(tmp_path, result(marker('W.1', 0, 0)), result(), result(marker('W.1', 0, 0)))
    assert fl['counts'] == {'total': 1, 'open': 1, 'waived': 0, 'fixed': 0, 'new': 0}


def test_a_run_cut_short_or_skipping_the_rule_does_not_tick_anything_off(tmp_path, clock):
    fl = runs(tmp_path, result(marker('W.1', 0, 0), marker('S.2', 1, 1)),
              result(marker('S.2', 1, 1), truncated=True), result(marker('S.2', 1, 1), skipped=('W.1',)))
    assert fl['counts']['fixed'] == 0 and fl['counts']['open'] == 2


def test_two_violations_of_a_rule_close_together_are_each_followed(tmp_path, clock):
    fl = runs(tmp_path, result(marker('S.2', 0, 0), marker('S.2', 0.003, 0)), result(marker('S.2', 0.003, 0)))
    assert fl['counts'] == {'total': 2, 'open': 1, 'waived': 0, 'fixed': 1, 'new': 0}
    assert next(it for it in fl['items'] if it['status'] == 'open')['bbox'][0] == 0.003


def test_specks_and_other_rule_sets_are_left_out(tmp_path, clock):
    drc_runs.record(str(tmp_path), 'chip', 'ground', result(marker('G.1', 5, 5)))
    fl = runs(tmp_path, result(marker('W.1', 0, 0), marker('W.1', 1, 1, tiny=True)))
    assert [it['rule'] for it in fl['items']] == ['W.1'] and len(fl['runs']) == 1
    assert [it['rule'] for it in drc_runs.fix_list(str(tmp_path), 'chip', 'ground')['items']] == ['G.1']


def test_the_list_starts_with_the_rules_version_of_the_latest_run(tmp_path, clock):
    fl = runs(tmp_path, result(marker('OLD', 0, 0), deck_hash='v1'), result(marker('W.1', 0, 0), deck_hash='v2'))
    assert [it['rule'] for it in fl['items']] == ['W.1'] and fl['start']['deck_hash'] == 'v2'


def test_start_again_makes_the_latest_run_the_list(tmp_path, clock):
    runs(tmp_path, result(marker('W.1', 0, 0), marker('S.2', 1, 1)), result(marker('S.2', 1, 1)))
    fl = drc_runs.restart_fix_list(str(tmp_path), 'chip', 'lab')
    assert fl['counts'] == {'total': 1, 'open': 1, 'waived': 0, 'fixed': 0, 'new': 0} and fl['start']['id'] == fl['latest']['id']
    fl = runs(tmp_path, result())
    assert fl['counts'] == {'total': 1, 'open': 0, 'waived': 0, 'fixed': 1, 'new': 0}
    assert json.loads((tmp_path / 'drc' / 'fixlist.json').read_text())['chip']['lab'] == fl['start']['id']
    with pytest.raises(drc_runs.SaveError, match='run DRC first'):
        drc_runs.restart_fix_list(str(tmp_path), 'chip', 'connectivity')


def test_save_result_fills_in_the_recorded_run_instead_of_a_second_folder(tmp_path, clock):
    r = result(marker('W.1', 0, 0))
    rec = drc_runs.record(str(tmp_path), 'chip', 'lab', r)
    out = drc_runs.save(str(tmp_path), 'chip', {'name': 'chip'}, {'shapes': []}, 'lab', r, 'LYRDB', folder=rec['folder'])
    assert out['folder'] == rec['folder'] and len(drc_runs.history(str(tmp_path), 'chip')) == 1
    run = json.loads((Path(rec['folder']) / 'run.json').read_text())
    assert run['full'] is True and run['saved'] == '2026-11-20T14:00:01' and 'reproduce' in run
    assert (Path(rec['folder']) / 'checked_design.json').is_file() and (Path(rec['folder']) / 'chip.lyrdb').is_file()
    with pytest.raises(drc_runs.SaveError, match='Not a DRC run of chip'):
        drc_runs.save(str(tmp_path), 'chip', {}, {}, 'lab', r, folder=str(tmp_path))


def test_a_recorded_run_cannot_be_run_again_and_says_why(tmp_path, clock):
    rec = drc_runs.record(str(tmp_path), 'chip', 'lab', result())
    with pytest.raises(drc_runs.SaveError, match='Save result keeps'):
        drc_runs.rerun(rec['folder'])


def test_a_run_json_without_a_full_field_counts_as_a_full_run(tmp_path):
    folder = tmp_path / 'drc' / 'chip_DRC_2026-11-01_10-00-00'
    folder.mkdir(parents=True)
    (folder / 'run.json').write_text(json.dumps({'design': 'chip', 'saved': '2026-11-01T10:00:00', 'ruleset': 'lab'}))
    (folder / 'result.json').write_text(json.dumps(result(marker('W.1', 0, 0))))
    [h] = drc_runs.history(str(tmp_path), 'chip')
    assert h['full'] is True
    assert drc_runs.fix_list(str(tmp_path), 'chip', 'lab')['counts']['open'] == 1


# ---------------------------------------------------------------------- waivers
def test_a_waived_finding_counts_as_waived_while_checks_keep_finding_it(tmp_path, clock):
    fl = runs(tmp_path, result(marker('W.1', 0, 0), marker('S.2', 1, 1)))
    s2 = next(it for it in fl['items'] if it['rule'] == 'S.2')
    fl = drc_runs.waive(str(tmp_path), 'chip', 'lab', 'S.2', s2['bbox'], '  foundry exception 12  ')
    assert fl['counts'] == {'total': 2, 'open': 1, 'waived': 1, 'fixed': 0, 'new': 0}
    waived = next(it for it in fl['items'] if it['status'] == 'waived')
    assert waived['rule'] == 'S.2' and waived['waiver']['reason'] == 'foundry exception 12' and waived['marker'] == 1
    assert [it['status'] for it in fl['items']] == ['open', 'waived']  # open first
    fl = runs(tmp_path, result(marker('W.1', 0, 0), marker('S.2', 1.002, 1)))  # moved 2 um: still waived
    assert fl['counts']['waived'] == 1 and fl['waivers'][0]['item'] is not None
    fl = runs(tmp_path, result(marker('W.1', 0, 0), marker('S.2', 1.05, 1)))  # 50 um away: another finding, open
    assert fl['counts']['waived'] == 0 and fl['waivers'][0]['item'] is None


def test_a_waiver_needs_a_reason_and_can_be_removed(tmp_path, clock):
    runs(tmp_path, result(marker('W.1', 0, 0)))
    with pytest.raises(drc_runs.SaveError, match='reason'):
        drc_runs.waive(str(tmp_path), 'chip', 'lab', 'W.1', [0, 0, 0.002, 0.002], '   ')
    fl = drc_runs.waive(str(tmp_path), 'chip', 'lab', 'W.1', [0, 0, 0.002, 0.002], 'intended')
    stored = json.loads((tmp_path / 'drc' / 'waivers.json').read_text())['chip']['lab']
    assert [w['reason'] for w in stored] == ['intended']
    fl = drc_runs.unwaive(str(tmp_path), 'chip', 'lab', fl['waivers'][0]['id'])
    assert fl['counts']['open'] == 1 and fl['waivers'] == []
    with pytest.raises(drc_runs.SaveError, match='No waiver'):
        drc_runs.unwaive(str(tmp_path), 'chip', 'lab', 'nope')


def test_the_assistant_cannot_waive(tmp_path, clock):
    from backend.services import actor
    runs(tmp_path, result(marker('W.1', 0, 0)))
    token = actor.use('assistant')
    try:
        with pytest.raises(drc_runs.SaveError, match='Only a person'):
            drc_runs.waive(str(tmp_path), 'chip', 'lab', 'W.1', [0, 0, 0.002, 0.002], 'looks fine to me')
    finally:
        actor.reset(token)
    assert not (tmp_path / 'drc' / 'waivers.json').exists()


def test_a_fixed_finding_is_not_waived_and_its_waiver_shows_unused(tmp_path, clock):
    runs(tmp_path, result(marker('W.1', 0, 0)))
    drc_runs.waive(str(tmp_path), 'chip', 'lab', 'W.1', [0, 0, 0.002, 0.002], 'intended')
    fl = runs(tmp_path, result())
    assert fl['counts'] == {'total': 1, 'open': 0, 'waived': 0, 'fixed': 1, 'new': 0}
    assert fl['waivers'][0]['item'] is None


def test_two_checks_in_the_same_second_each_get_a_folder(tmp_path, monkeypatch):
    """Two tabs, or the user and the assistant, recording at once: no FileExistsError, a _2 folder."""
    fixed = datetime(2026, 11, 21, 9, 0, 0)

    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed
    monkeypatch.setattr(drc_runs, 'datetime', Frozen)
    a = drc_runs.record(str(tmp_path), 'chip', 'lab', result())
    b = drc_runs.record(str(tmp_path), 'chip', 'lab', result())
    assert Path(b['folder']).name == Path(a['folder']).name + '_2'


def test_a_broken_waivers_file_is_refused_not_overwritten(tmp_path, clock):
    runs(tmp_path, result(marker('W.1', 0, 0)))
    store = tmp_path / 'drc' / 'waivers.json'
    store.write_text('{"chip": {"lab": [{"id": "x", "rule": "W.1"},]}}')  # a hand edit with a trailing comma
    with pytest.raises(drc_runs.SaveError, match='not valid JSON'):
        drc_runs.waive(str(tmp_path), 'chip', 'lab', 'W.1', [0, 0, 0.002, 0.002], 'a test pad')
    assert store.read_text().endswith(',]}}')  # left as it was


def test_the_history_keeps_the_newest_recorded_runs_and_every_saved_one(tmp_path, clock, monkeypatch):
    monkeypatch.setattr(drc_runs, 'KEEP_RECORDED', 3)
    first = drc_runs.record(str(tmp_path), 'chip', 'lab', result(marker('W.1', 0, 0)))
    drc_runs.save(str(tmp_path), 'chip', {}, {'shapes': []}, 'lab', result(marker('W.1', 0, 0)), folder=first['folder'])
    for _ in range(5):
        drc_runs.record(str(tmp_path), 'chip', 'lab', result(marker('W.1', 0, 0)))
    runs = drc_runs.history(str(tmp_path), 'chip', 'lab')
    assert len(runs) == 4 and runs[0]['id'] == first['id'] and runs[0]['full']  # the saved run stays, 3 newest records


def test_matching_through_the_grid_finds_the_same_pairs_as_every_pair(tmp_path):
    import random
    rnd = random.Random(1)
    before = [marker('S.1', rnd.uniform(0, 2), rnd.uniform(0, 2)) for _ in range(300)]
    now = [{**m, 'bbox': [v + rnd.uniform(-0.003, 0.003) for v in m['bbox']]} for m in before[::2]]
    now.append(marker('S.1', -1, -1, size=4))  # one finding over everything (a ground plane)
    tol = 0.005
    hit = drc_runs._match(before, now, tol)
    brute = {}
    pairs = sorted(((drc_runs._center(a['bbox'])[0] - drc_runs._center(b['bbox'])[0]) ** 2
                    + (drc_runs._center(a['bbox'])[1] - drc_runs._center(b['bbox'])[1]) ** 2, i, j)
                   for i, a in enumerate(before) for j, b in enumerate(now)
                   if a['bbox'][0] - tol <= b['bbox'][2] and b['bbox'][0] <= a['bbox'][2] + tol
                   and a['bbox'][1] - tol <= b['bbox'][3] and b['bbox'][1] <= a['bbox'][3] + tol)
    used = set()
    for _, i, j in pairs:
        if i not in brute and j not in used:
            brute[i] = j
            used.add(j)
    assert hit == brute


@pytest.mark.parametrize('unit, um', [('cm', 1e-4), ('m', 1e-6), ('nm', 1e3)])
def test_the_tolerance_follows_the_unit_of_the_result(tmp_path, clock, unit, um):
    """Two findings 100 um apart stay two in any unit, and a waiver moves with the same tolerance."""
    def at(x_um):
        return marker('W.1', x_um * um, 0, size=um)
    fl = runs(tmp_path, result(at(0), unit=unit), result(at(100), unit=unit))  # 100 um away: another finding
    assert fl['counts'] == {'total': 2, 'open': 1, 'waived': 0, 'fixed': 1, 'new': 1}
    fl = runs(tmp_path, result(at(100), unit=unit))
    item = next(it for it in fl['items'] if it['status'] == 'open')
    drc_runs.waive(str(tmp_path), 'chip', 'lab', 'W.1', item['bbox'], 'reason')
    fl = runs(tmp_path, result(at(102), unit=unit))  # 2 um: still the waived finding
    assert fl['counts']['waived'] == 1
    fl = runs(tmp_path, result(at(160), unit=unit))  # 60 um: not the waived finding
    assert fl['counts']['waived'] == 0
