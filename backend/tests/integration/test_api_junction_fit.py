"""/api/design/junction-circuits/fit: a junction-circuit template placed from a click in a metal gap of the loaded design.

Rules:
- the answer is the template's settings with what was found at the click (the metal gap), its origin `at` (the middle
  of the gap) and its angle and layer, ready to add with POST /api/design/junctions; nothing is changed
- a click on the metal, an unknown template or a setting the template does not have is a 400; no loaded design is a
  409; a request without a template or a click is a 422
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services import design_loader
from backend.tests.unit import jj_sizes as sz
from backend.tests.unit.test_junction_circuits import _base

client = TestClient(app)


@pytest.fixture
def loaded(tmp_path):
    """A pad in a pocket: the gap runs from the pad's edge (x = 0) to the pocket's (x = 30 um)."""
    script = tmp_path / 'chip.py'
    script.write_text('# chip', encoding='utf-8')
    design_loader._current = {'ok': True, 'script_path': str(script), 'log': '', 'design': _base()}
    return script


def _fit(**body):
    # the templates have no built-in sizes: the test's own made-up ones (jj_sizes) are sent
    return client.post('/api/design/junction-circuits/fit',
                       json={'template': 'squid', 'settings': sz.SQUID, 'at': [0.01, 0.0], **body})


def test_a_click_in_the_gap_places_the_template_across_the_gap(loaded):
    r = _fit()
    assert r.status_code == 200, r.text
    f = r.json()
    assert f['at'] == pytest.approx([0.015, 0.0], abs=1e-9) and f['angle'] == 0 and f['layer'] == 1  # the middle, mm
    assert f['settings']['metal_gap'] == pytest.approx(30.0)
    assert design_loader.current()['design'].get('jj_circuits') in (None, [])  # placing adds nothing yet


def test_the_settings_sent_are_kept_and_the_gap_is_measured(loaded):
    f = _fit(template='single', settings={**sz.SINGLE, 'junction_width': 0.35}).json()
    assert f['template'] == 'single' and f['settings']['junction_width'] == 0.35
    assert f['settings']['metal_gap'] == pytest.approx(30.0)  # the pocket's edge is 30 um from the pad's


@pytest.mark.parametrize('body, detail', [
    ({'at': [-0.05, 0.0]}, 'not on the metal'),
    ({'template': 'nope'}, 'Unknown junction template'),
    ({'settings': {**sz.SQUID, 'junction_width': 0.3}}, 'Unknown junction setting "junction_width"'),
])
def test_a_click_on_metal_an_unknown_template_or_setting_is_400(loaded, body, detail):
    r = _fit(**body)
    assert r.status_code == 400 and detail in r.json()['detail']


def test_without_a_design_is_409():
    r = _fit()
    assert r.status_code == 409 and 'No design is loaded' in r.json()['detail']


def test_missing_fields_are_422(loaded):
    assert client.post('/api/design/junction-circuits/fit', json={'at': [0.01, 0.0]}).status_code == 422
    assert client.post('/api/design/junction-circuits/fit', json={'template': 'squid'}).status_code == 422
    assert client.post('/api/design/junction-circuits/fit', json={'template': 'squid', 'at': 'here'}).status_code == 422
