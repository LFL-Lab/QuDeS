"""A violation marker is the offending design shape, never a zone sized by the rule's value.

The DRC service gives codes and regions only. A region drawn from the value (A grown by an enclosure margin, a keep-out
box's edge, a clearance band) would give the value away to whoever sees the marker, such as the assistant or a result
saved in a design folder.
"""
from pathlib import Path

import klayout.db as db

from backend.services import drc, drc_runs

LAYERS = {'A': {'gds': '1/0', 'tier': 'Chip'}, 'B': {'gds': '2/0', 'tier': 'Chip'},
          'Edge': {'gds': '95/0', 'tier': 'Chip'}}


def _check(rule, reg):
    out = drc.check(reg, 0.001, {'version': 2, 'name': 'Lab', 'layers': LAYERS, 'rules': {'R.1': rule}})
    return out['markers']


def _box(m):
    return [round(v, 6) for v in m['bbox']]


def test_an_exact_enclosure_marker_is_the_inner_shape_not_it_grown_by_the_margin():
    a = db.Box(10_000, 10_000, 20_000, 20_000)  # 10 um square
    # B reaches 5 um beyond A all around: an exact 3 um margin is broken by "reaches more than" on every side
    reg = {'1/0': db.Region(a), '2/0': db.Region(a.enlarged(5_000, 5_000))}
    markers = _check('enclosure(A, B) == 3', reg)
    assert markers and all(_box(m) == [10.0, 10.0, 20.0, 20.0] for m in markers)  # A itself, not A grown by 3 um
    # B reaches 1 um: a shortfall of the 3 um margin, again marked on A, not on the uncovered band
    reg['2/0'] = db.Region(a.enlarged(1_000, 1_000))
    markers = _check('enclosure(A, B) == 3', reg)
    assert markers and all(_box(m) == [10.0, 10.0, 20.0, 20.0] for m in markers)


def test_a_boundary_clearance_marker_is_the_whole_shape_not_the_band():
    reg = {'2/0': db.Region(db.Box(0, 0, 100_000, 100_000)),
           '1/0': db.Region(db.Box(95_000, 40_000, 140_000, 60_000))}  # crosses B's right edge, 45 um long
    [m] = _check('boundary_clearance(A, B) >= 10', reg)
    assert _box(m) == [95.0, 40.0, 140.0, 60.0]  # the shape, not its part within 10 um of the edge


def test_a_corner_keepout_marker_is_the_whole_shape_not_the_keepout_box():
    reg = {'95/0': db.Region(db.Box(0, 0, 1_000_000, 1_000_000)),
           '2/0': db.Region(db.Box(0, 950_000, 500_000, 1_000_000))}  # a strip along the top, through the corner
    [m] = _check('corner_keepout(Edge, B, 300 x 100, upper-left)', reg)
    assert _box(m) == [0.0, 950.0, 500.0, 1000.0]  # the strip, not its 300 um long part inside the corner box


def test_a_public_result_says_a_manual_rule_is_manual_without_its_wording():
    result = {'rules': [{'id': 'BP.1', 'severity': 'error', 'count': 0, 'skipped': 'checked by hand: pad pitch >= 100 um'}],
              'markers': [], 'counts': {'error': 0, 'warning': 0}}
    [r] = drc.public(result, None)['rules']
    assert r['skipped'] == 'checked by hand'


def test_save_result_copies_only_the_checks_own_gds_files(tmp_path):
    check = tmp_path / 'work' / 'check_abc'
    check.mkdir(parents=True)
    own = check / 'design_1nm.gds'
    own.write_bytes(b'gds')
    secret = tmp_path / 'credentials.json'
    secret.write_text('{"token": "x"}')
    result = {'markers': [], 'counts': {}, 'gds': str(own)}
    out = drc_runs.save(str(tmp_path / 'design'), 'chip', {}, {'shapes': []}, 'lab', result)
    assert out['files'].get('gds') == ['gds/design_1nm.gds']
    assert not any(p.name == 'credentials.json' for p in Path(out['folder']).rglob('*'))
    out = drc_runs.save(str(tmp_path / 'design'), 'chip', {}, {'shapes': []}, 'lab', {**result, 'gds': str(secret)})
    assert 'gds' not in out['files']
    assert not any(p.name == 'credentials.json' for p in Path(out['folder']).rglob('*'))
