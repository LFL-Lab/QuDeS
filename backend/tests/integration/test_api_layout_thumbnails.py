"""The Design tab's palette pictures built by the real engines (GET /api/layout/thumbnail/{tool}/{name}).

Each tool's library gives every component a picture key, and a component asked for by it is drawn from its own
geometry: a transmon of Qiskit Metal and gdsfactory (Metal's with its pocket cut out of the ground) and gdswell's
launcher. gdsfactory / gdswell run in
the layout environment (skipped when it is not set up). The pictures go to this run's data folder, never the app's.
"""
import pytest

from backend.services import script_kind
from backend.services.layout import manager, thumbnails

needs_layout_env = pytest.mark.skipif(script_kind.layout_python() is None, reason='layout environment not set up')


@pytest.fixture(scope='module', autouse=True)
def _stop_hosts():
    yield
    manager.shutdown()


@pytest.fixture(autouse=True)
def _cache_here(tmp_path, monkeypatch):
    monkeypatch.setattr(thumbnails, 'cache_dir', lambda: tmp_path / 'thumbnails')


@pytest.mark.parametrize('tool, name, gap', [
    ('metal', 'TransmonPocket', True),
    pytest.param('gdsfactory', 'double_pad_transmon', None, marks=needs_layout_env),
    pytest.param('gdswell', 'launcher', None, marks=needs_layout_env),
    # a cell drawn only on its own layer (a TSV), not on the chip's metal
    pytest.param('gdsfactory', 'tsv', None, marks=needs_layout_env),
])
def test_a_library_component_is_drawn_from_its_geometry(client, tool, name, gap):
    comps = {c['name']: c for c in client.get(f'/api/layout/library/{tool}').json()['components']}
    key = comps[name]['thumb']
    assert key and all('source' not in c for c in comps.values())
    pic = client.get(f'/api/layout/thumbnail/{tool}/{name}?key={key}').json()
    assert pic['ok'] and pic['key'] == key and pic['metal'].startswith('M')
    assert max(pic['view'][2:]) == pytest.approx(100, abs=0.2)
    if gap:
        assert pic['gap'].startswith('M')
