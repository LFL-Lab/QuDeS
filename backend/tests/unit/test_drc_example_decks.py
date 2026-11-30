"""The built-in deck in backend/drc_decks (docs/drc/examples/README.md): QPDK (gdsfactory quantum-rf-pdk, MIT).

- qpdk.json reads, and on a small layout made to break its rules it reports exactly those: a 1.5 um metal strip
  (MET.W.1), a 1.5 um slot (MET.S.1), an indium bump 3 um from a slot edge (JOIN.E.1.bottom) and metal in the dicing
  frame (CUT.K.1); a clean 10 / 6 um CPW and a well landed bump pass.
- The deck is listed as a built-in rule set without a vault or a service, and Run DRC checks against it in-process by
  default. A vault deck of the same id replaces the built-in one.
"""
from __future__ import annotations

import json
from pathlib import Path

import klayout.db as db

from backend.services import drc, drc_client, drc_deck as dd

BUILTIN = Path(__file__).resolve().parents[3] / 'backend' / 'drc_decks'
DBU = 0.001


def box(x0, y0, x1, y1):
    return db.Box(round(x0 / DBU), round(y0 / DBU), round(x1 / DBU), round(y1 / DBU))


def region(*boxes):
    return db.Region(list(boxes))


def test_the_qpdk_example_deck_reports_what_breaks_its_rules():
    deck = dd.expand(json.loads((BUILTIN / 'qpdk.json').read_text(encoding='utf-8')))
    chip = region(box(0, 0, 400, 200))  # the bottom chip
    # slots in the metal: a 10 um CPW with 6 um gaps (clean), a 1.5 um wide strip between two slots, a 1.5 um wide slot
    slots = region(box(20, 20, 26, 180), box(36, 20, 42, 180),
                   box(100, 20, 110, 180), box(111.5, 20, 121.5, 180),
                   box(200, 20, 201.5, 180))
    regions = {
        '95/0': chip,
        '1/0': chip - slots,  # the metal, positive, as the Design tab writes it
        # indium bumps: one 20 um from any slot edge, one 3 um from the slot at x = 200 (enclosure 5 um needed)
        '30/0': region(box(300, 90, 320, 110), box(180, 90, 197, 110)),
        '70/0': region(box(360, 0, 400, 30)),  # the dicing frame, over metal
    }
    result = drc.check(regions, DBU, deck)
    found = {r['id']: r['count'] for r in result['rules'] if r['count']}
    assert found == {'MET.W.1': 1, 'MET.S.1': 1, 'JOIN.E.1.bottom': 1, 'CUT.K.1': 1}
    skipped = {r['id']: r['skipped'] for r in result['rules']}
    assert skipped['JJ.O.1'].startswith('checked by hand') and skipped['RF.C.1'] == 'off'


def test_the_built_in_deck_is_listed_without_a_vault_and_never_need_the_service(tmp_path, monkeypatch):
    """The QPDK deck ships in backend/drc_decks: listed in-process as a rule set, marked built in."""
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path / 'no_vault'))
    sets = {s['id']: s for s in drc_client.rulesets()}
    assert list(sets) == ['qpdk']
    assert all(s['builtin'] and not s['locked'] and 'error' not in s and s['count'] > 0 for s in sets.values())
    assert sets['qpdk']['label'] == 'QPDK (gdsfactory quantum-rf-pdk)'
    assert drc.validate_deck(drc.load_deck('qpdk'))['name'].startswith('QPDK')
    chip = region(box(0, 0, 100, 100))
    regions = {'95/0': chip, '1/0': chip - region(box(40, 0, 41, 100))}  # metal with a 1 um slot
    found = {r['id']: r['count'] for r in drc.check(regions, DBU, drc.load_deck('qpdk'))['rules'] if r['count']}
    assert found == {'MET.S.1': 1}


def _line_design(w):  # mm: a ground plane with a slot of width w on each side of a line of width w
    u = w / 1000
    ground = [[[[-1, -1], [1, -1], [1, 1], [-1, 1], [-1, -1]],
               [[-1.5 * u, -0.5], [1.5 * u, -0.5], [1.5 * u, 0.5], [-1.5 * u, 0.5], [-1.5 * u, -0.5]]]]
    line = [[[-0.5 * u, -0.5], [0.5 * u, -0.5], [0.5 * u, 0.5], [-0.5 * u, 0.5], [-0.5 * u, -0.5]]]
    chips = [{'name': 'main', 'bounds': [-1, -1, 1, 1]}]
    return {'units': 'mm', 'chips': chips, 'bounds': chips[0]['bounds'], 'layers': [1],
            'shapes': [{'id': 0, 'component': 'Q', 'element': 'line', 'kind': 'poly', 'layer': 1, 'chip': 'main',
                        'subtract': False, 'helper': False, 'polygons': [line], 'lines': []}],
            'ground': [{'layer': 1, 'chip': 'main', 'polygons': ground}]}


def test_run_drc_checks_a_design_against_qpdk_in_process_by_default(tmp_path, monkeypatch):
    """No vault and no service: a 2 um line with 2 um slots passes, a 1 um one breaks MET.W.1 and MET.S.1."""
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path / 'no_vault'))
    ok = drc_client.check_design(_line_design(2.0), None)
    bad = drc_client.check_design(_line_design(1.0), 'qpdk')
    counts = lambda r: {x['id']: x['count'] for x in r['rules']}  # noqa: E731
    assert ok['ruleset'] == 'qpdk' and counts(ok)['MET.W.1'] == 0 and counts(ok)['MET.S.1'] == 0
    assert ok['counts']['error'] == 0
    assert bad['ruleset'] == 'qpdk' and counts(bad)['MET.W.1'] >= 1 and counts(bad)['MET.S.1'] >= 1
    assert {m['rule'] for m in bad['markers']} == {'MET.W.1', 'MET.S.1'}


def test_a_vault_deck_of_the_same_id_replaces_the_built_in_one(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path))
    (tmp_path / 'qpdk.json').write_text(json.dumps({'name': 'Lab QPDK', 'rules': [
        {'id': 'MET.W.1', 'kind': 'width', 'layer': '1/0', 'value': 0.5}]}), encoding='utf-8')
    sets = {s['id']: s for s in drc_client.rulesets()}
    assert sets['qpdk']['label'] == 'Lab QPDK' and sets['qpdk']['builtin'] is False
    out = drc_client.check_design(_line_design(1.0), 'qpdk')  # 1 um passes the lab's 0.5 um, and it has no spacing rule
    assert [r['id'] for r in out['rules']] == ['MET.W.1'] and out['counts']['error'] == 0


def test_the_qpdk_design_deck_checks_a_design_tab_layout():
    """qpdk.json: QPDK's rules on the layers the Design tab writes (positive metal on 1/0, the chip on SUBSTRATE): a 2 um
    line in the chip's ground passes, a 1 um line with 1 um slots breaks MET.W.1 and MET.S.1."""
    from backend.services import drc_design

    deck = dd.expand(json.loads((BUILTIN / 'qpdk.json').read_text(encoding='utf-8')))
    assert deck['design_map']['chip_edge'] == '95/0'
    ok = drc_design.check_design(_line_design(2.0), deck)
    bad = drc_design.check_design(_line_design(1.0), deck)
    counts = lambda r: {x['id']: x['count'] for x in r['rules']}  # noqa: E731
    assert counts(ok)['MET.W.1'] == 0 and counts(ok)['MET.S.1'] == 0
    assert counts(bad)['MET.W.1'] >= 1 and counts(bad)['MET.S.1'] >= 1
