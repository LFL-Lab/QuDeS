"""/api/layout/stack-parts and /api/layout/ground_corners: what the Design tab needs to draw a stack's bumps and
hardstops, and to pick the ground corners a fillet would round.

Rules:
- /stack-parts answers the shapes of the bumps and hardstops from their Component Builder files (layout/fixture_parts):
  sizes in mm, the shape, the bump's layers and the hardstop's clearance, and notes for a file that cannot be used
- /ground_corners answers {corners: [{at, kind, wedge}]} in mm, in the chip's own frame, for a fillet radius above 0 and
  at most 0.1 mm (anything else is a 400 and builds nothing); `within` keeps only the corners in that box
- a single chip is picked without a chip id, a stack's corners on one of its chips: the other way round is a bad
  request (400), as is a document that does not validate; a layout engine that fails is a 502
The build runs Qiskit Metal in this process (the in_process fixture of the unit tests), not in its worker.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services.layout import fixture_parts, manager
from backend.tests.unit.test_ground_fillets_build import _doc, _single, in_process  # noqa: F401  (fixture)

client = TestClient(app)


def _corners(doc, radius=0.005, **kw):
    return client.post('/api/layout/ground_corners', json={'doc': doc, 'radius': radius, **kw})


# ---------------------------------------------------------------- stack-parts

def test_stack_parts_are_the_component_builder_shapes():
    fixture_parts._cache.update(key=None, spec=None)
    r = client.get('/api/layout/stack-parts')
    assert r.status_code == 200
    body = r.json()
    assert body == fixture_parts.spec()
    assert {'bump', 'hardstop', 'notes'} <= set(body)
    assert {'size', 'shape', 'exists'} <= set(body['bump']) and {'size', 'shape', 'exists'} <= set(body['hardstop'])
    assert isinstance(body['notes'], list)


def test_stack_parts_without_the_bump_file_have_no_built_in_size(monkeypatch, tmp_path):
    real = fixture_parts._path
    monkeypatch.setattr(fixture_parts, '_path', lambda kind: tmp_path / 'gone.sketch.json' if kind == 'bump' else real(kind))
    monkeypatch.setattr(fixture_parts, '_cache', {'key': None, 'spec': None})
    body = client.get('/api/layout/stack-parts').json()
    assert body['bump']['size'] is None and body['bump']['exists'] is False  # set in the Chip stack panel instead


# ---------------------------------------------------------------- ground_corners

def test_a_single_chip_s_corners(in_process):  # noqa: F811
    r = _corners(_single())
    assert r.status_code == 200, r.text
    corners = r.json()['corners']
    assert len(corners) >= 4 and {'at', 'kind', 'wedge'} <= set(corners[0])
    assert corners == manager.ground_corners(_single(), None, 0.005)


def test_within_keeps_only_the_corners_in_view(in_process):  # noqa: F811
    every = _corners(_single()).json()['corners']
    x0, y0 = every[0]['at']
    box = [x0 - 0.01, y0 - 0.01, x0 + 0.01, y0 + 0.01]  # two radii around one corner
    some = _corners(_single(), within=box).json()['corners']
    assert 0 < len(some) < len(every) and every[0] in some
    far = _corners(_single(), within=[5, 5, 6, 6]).json()['corners']
    assert far == []


def test_a_stack_s_corners_are_picked_on_one_of_its_chips(in_process):  # noqa: F811
    r = _corners(_doc(45), chip='c1')
    assert r.status_code == 200 and r.json()['corners']
    for chip in (None, 'c9'):
        r = _corners(_doc(45), chip=chip)
        assert r.status_code == 400 and 'chip of the stack' in r.json()['detail']
    r = _corners(_single(), chip='c1')
    assert r.status_code == 400 and 'single chip' in r.json()['detail']


@pytest.mark.parametrize('radius', [0, -0.01, 0.1001, 1])
def test_a_radius_outside_0_to_0_1_mm_is_400(monkeypatch, radius):
    monkeypatch.setattr(manager, 'ground_corners', lambda *a: pytest.fail('nothing should be built'))
    r = _corners({'tool': 'metal'}, radius=radius)
    assert r.status_code == 400 and 'radius' in r.json()['detail']


def test_the_largest_radius_is_accepted(monkeypatch):
    seen = []
    monkeypatch.setattr(manager, 'ground_corners', lambda *a: seen.append(a) or [])
    assert _corners({'tool': 'metal'}, radius=0.1, chip='c1', within=[0, 0, 1, 1]).json() == {'corners': []}
    assert seen == [({'tool': 'metal'}, 'c1', 0.1, [0, 0, 1, 1], None)]  # no keep_um: the chip's fillets decide


def test_bad_requests_and_engine_failures(monkeypatch):
    assert client.post('/api/layout/ground_corners', json={'doc': {}}).status_code == 422  # no radius
    assert _corners({'tool': 'nope', 'instances': []}).status_code == 400  # a document that does not validate

    def engine_down(*a):
        raise manager.LayoutError('The layout engine process stopped; try again.')
    monkeypatch.setattr(manager, 'ground_corners', engine_down)
    r = _corners({'tool': 'metal'})
    assert r.status_code == 502 and 'engine process stopped' in r.json()['detail']
