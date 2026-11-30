"""Where a check goes when the DRC service runs (services/drc_client.py): the vault's rule sets to the service, the
built-in QPDK deck in-process, which the service's code copy does not hold. A vault deck of a built-in id goes to the
service. The service here is a fake that holds one lab deck and records what it was asked."""
import json

import pytest

from backend.services import drc, drc_client

DESIGN = {'units': 'mm', 'shapes': [], 'ground': []}


class FakeService:
    def __init__(self, held):
        self.held = held
        self.asked = []

    def __call__(self, method, path, body=None, timeout=0):
        self.asked.append((method, path, (body or {}).get('ruleset')))
        if path == '/rulesets':
            return [{'id': rid, 'label': rid, 'count': 1, 'locked': False} for rid in self.held]
        return {'markers': [], 'rules': [], 'counts': {'error': 0, 'warning': 0}, 'ruleset': body['ruleset']}


@pytest.fixture
def service(tmp_path, monkeypatch):
    """A running service that holds the rule set 'lab'; the app's own vault is empty (the service's, locked)."""
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path / 'not_readable_here'))
    fake = FakeService(['lab'])
    monkeypatch.setattr(drc_client, '_call', fake)
    return fake


def checks(fake):
    return [asked for asked in fake.asked if asked[1].startswith('/check')]


def test_the_listing_adds_the_built_in_deck_to_the_service_s_and_puts_the_default_first(service):
    sets = drc_client.rulesets()
    assert [s['id'] for s in sets] == ['qpdk', 'lab']
    assert [s['builtin'] for s in sets] == [True, False]


def test_a_built_in_set_is_checked_in_process_and_the_service_is_not_asked(service):
    out = drc_client.check_design(DESIGN, 'qpdk')
    assert out['ruleset'] == 'qpdk' and checks(service) == []


def test_no_choice_means_qpdk_in_process(service):
    assert drc_client.check_design(DESIGN, None)['ruleset'] == 'qpdk'
    assert checks(service) == []


def test_a_vault_set_goes_to_the_service(service):
    assert drc_client.check_design(DESIGN, 'lab')['ruleset'] == 'lab'
    assert checks(service) == [('POST', '/check/design', 'lab')]


def test_a_vault_deck_of_a_built_in_id_goes_to_the_service(service):
    service.held = ['qpdk']
    assert [(s['id'], s['builtin']) for s in drc_client.rulesets()] == [('qpdk', False)]
    assert drc_client.check_design(DESIGN, None)['ruleset'] == 'qpdk'
    assert checks(service) == [('POST', '/check/design', 'qpdk')]  # the name is sent, so the service does not choose


def test_an_unknown_set_is_left_to_the_service_to_refuse(service):
    drc_client.check_design(DESIGN, 'nope')
    assert checks(service) == [('POST', '/check/design', 'nope')]


def test_the_vault_s_state_does_not_change_the_built_in_listing(tmp_path, monkeypatch):
    """Nothing listens and the vault is the service's: the vault decks are hidden, the public one stays."""
    monkeypatch.setenv('QUDES_DRC_VAULT', str(tmp_path))
    monkeypatch.setattr(drc_client, '_listening', lambda: False)
    monkeypatch.setattr(drc_client, 'vault_locked', lambda: True)
    assert [s['id'] for s in drc_client.rulesets()] == ['qpdk']
    assert drc_client.check_design(DESIGN, None)['ruleset'] == 'qpdk'
    with pytest.raises(drc.DrcError, match='not running'):
        drc_client.check_design(DESIGN, 'lab')
