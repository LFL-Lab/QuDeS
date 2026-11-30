"""Foundry profiles (services/foundry.py, GET /api/foundries): the app ships QPDK; each other is a JSON file the user adds."""
import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.services import foundry

EXAMPLE = Path(__file__).resolve().parents[3] / 'docs' / 'foundry' / 'example.json'


@pytest.fixture
def folder(tmp_path, monkeypatch):
    monkeypatch.setenv('QUDES_FOUNDRIES', str(tmp_path))
    return tmp_path


def _write(folder, name, data):
    (folder / f'{name}.json').write_text(json.dumps(data) if not isinstance(data, str) else data, encoding='utf-8')


def test_without_a_foundry_folder_there_is_no_foundry_and_the_built_in_qpdk(folder):
    assert [p['id'] for p in foundry.profiles()] == ['qpdk'] and foundry.profiles()[0]['builtin'] is True
    assert [f['id'] for f in foundry.listing()['foundries']] == ['none', 'qpdk']
    assert foundry.listing()['foundries'][0] == {'id': 'none', 'label': 'No foundry'}
    assert foundry.get(None) is None and foundry.get('none') is None and foundry.get('example') is None
    assert foundry.bump_rules('example') == {'min_gap': 0.0, 'corner_zone': 0.0}


def test_the_documented_example_reads_and_is_used(folder):
    _write(folder, 'example', EXAMPLE.read_text(encoding='utf-8'))
    prof = foundry.get('example')
    assert prof['label'] and prof['chip']['size_x'] > 0
    assert set(prof['presets']) <= {'single', 'flip'}
    rules = foundry.bump_rules('example')
    assert rules['min_gap'] == pytest.approx(prof['bump_rules']['min_gap_um'] / 1000)
    assert [f['id'] for f in foundry.listing()['foundries']] == ['none', 'example', 'qpdk']


def test_the_id_is_the_file_name_unless_given_and_a_change_is_read_again(folder):
    _write(folder, 'acme', {'label': 'Acme', 'chip': {'size_x': 4, 'size_y': 4}})
    assert foundry.get('acme')['label'] == 'Acme'
    _write(folder, 'acme', {'id': 'acme2', 'label': 'Acme 2', 'chip': {'size_x': 4, 'size_y': 4}})
    os.utime(folder / 'acme.json', (1, 1))  # a different modification time: read again
    assert foundry.get('acme') is None and foundry.get('acme2')['label'] == 'Acme 2'


@pytest.mark.parametrize('data, why', [
    ({'chip': {'size_x': 0, 'size_y': 1}}, 'chip.size_x must be greater than 0'),
    ({'label': 'x', 'chip': 'big'}, 'chip must be an object'),
    ({'drc_ruleset': 'Not An Id'}, 'drc_ruleset must be a rule set id'),
    ({'chip': {'size_x': 1, 'size_y': 1}, 'presets': {'triple': []}}, 'only single, flip'),
    ({'chip': {'size_x': 1, 'size_y': 1}, 'presets': {'flip': [{'size_x': 1, 'size_y': 1, 'thickness': 0.5}]}}, 'must list 2'),
    ({'chip': {'size_x': 1, 'size_y': 1}, 'bump_rules': {'min_gap_um': 'x'}}, 'bump_rules.min_gap_um'),
    ({'id': 'none', 'chip': {'size_x': 1, 'size_y': 1}}, 'not a usable id'),
    ('{not json', ''),
])
def test_a_bad_profile_is_listed_with_the_reason_and_not_used(folder, data, why):
    _write(folder, 'bad', data)
    assert [p['id'] for p in foundry.profiles()] == ['qpdk']
    (err,) = foundry.errors()
    assert err.startswith('bad.json: ') and why in err


def test_the_api_lists_the_profiles(folder):
    from backend.main import app

    _write(folder, 'acme', {'label': 'Acme', 'chip': {'size_x': 4, 'size_y': 3}, 'bump_rules': {'min_gap_um': 30}})
    r = TestClient(app).get('/api/foundries')
    assert r.status_code == 200
    body = r.json()
    assert [f['id'] for f in body['foundries']] == ['none', 'acme', 'qpdk']
    assert body['foundries'][1]['bump_rules'] == {'min_gap_um': 30.0, 'corner_zone_um': 0.0}
    assert body['errors'] == [] and body['folder'] == str(folder)


def test_a_profile_names_its_deck_and_a_versioned_id_keeps_the_profile(folder):
    _write(folder, 'acme', {'label': 'Acme', 'chip': {'size_x': 4, 'size_y': 4},
                            'drc_ruleset': 'acme2_1'})
    _write(folder, 'free', {'label': 'Free'})  # no chip: a new design gets the app's free chip
    assert foundry.get('acme')['drc_ruleset'] == 'acme2_1' and 'chip' not in foundry.get('free')
    assert foundry.base_id('acme2_1') == 'acme' and foundry.base_id('acme_2025') == 'acme'
    assert foundry.base_id('acmex') == 'acmex' and foundry.get('acmex') is None
    assert foundry.deck_of('acme', 'acme') and foundry.deck_of('acme3_1', 'acme') and not foundry.deck_of('acmex', 'acme')


def test_the_built_in_qpdk_profile_names_the_qpdk_deck_and_a_file_of_the_same_id_replaces_it(folder):
    prof = foundry.get('qpdk')
    assert prof['drc_ruleset'] == 'qpdk' and prof['label'] == 'QPDK' and prof['builtin'] is True
    assert foundry.get('qpdk_2026') is prof  # a versioned deck of the same foundry
    _write(folder, 'qpdk', {'label': 'Lab QPDK', 'drc_ruleset': 'qpdk_2026'})
    mine = foundry.get('qpdk')
    assert mine['label'] == 'Lab QPDK' and mine['drc_ruleset'] == 'qpdk_2026' and mine['builtin'] is False


@pytest.mark.parametrize('key', ['min_gap_um', 'corner_zone_um'])
def test_a_negative_bump_rule_is_refused_by_name_and_zero_is_not_checked(folder, key):
    chip = {'size_x': 1, 'size_y': 1}
    _write(folder, 'bad', {'chip': chip, 'bump_rules': {key: -1}})
    assert [p['id'] for p in foundry.profiles()] == ['qpdk']
    (err,) = foundry.errors()
    assert f'bump_rules.{key}' in err
    _write(folder, 'bad', {'chip': chip, 'bump_rules': {key: 0}})
    assert {p['id'] for p in foundry.profiles()} == {'qpdk', 'bad'}
    assert not foundry.errors()
