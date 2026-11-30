"""/api/design/* error contract: which status code each endpoint answers with
and the message the UI shows.

Rules pinned down here:
- Every editing endpoint (boolean, undo, redo, junctions, mesh-rules, ports,
  open-ends, region and their /propose helpers) needs a loaded design and
  answers 409 "No design is loaded." otherwise.
- A design that is loaded but rejects the request (bad selection, invalid
  rule, unknown region method...) answers 400 with the service's message, and
  leaves the design (and its undo history) untouched.
- The saved-state endpoints work on the *script* of the loaded design; an
  unknown / malformed state id is 404, an unusable snapshot or unwritable
  folder is 400.
- A native file dialog that cannot open (no display) is a 500 with a message,
  never a hang.
"""
import pytest

from backend.services import design_loader, design_states, file_dialog
from backend.services.geometry_export import compute_ground


def _sq(x0, y0, s):
    return [[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]


@pytest.fixture
def design(tmp_path):
    """A one-pad chip (pad 0..1 mm) held as the current design."""
    shapes = [{'id': 0, 'component': 'A', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [_sq(0, 0, 1)], 'lines': []},
              {'id': 1, 'component': 'A', 'element': 'gap', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': True, 'helper': False, 'polygons': [_sq(-0.1, -0.1, 1.2)], 'lines': []}]
    chips = [{'name': 'main', 'bounds': [-2.0, -2.0, 3.0, 3.0]}]
    d = {'units': 'mm', 'bounds': [-2, -2, 3, 3], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes),
         'components': [{'name': 'A', 'id': 0, 'class_name': 'X', 'module': 'm', 'shape_count': 2, 'options': {}}],
         'variables': {}}
    script = tmp_path / 'chip.py'
    script.write_text('# chip', encoding='utf-8')
    design_loader._current = {'ok': True, 'script_path': str(script), 'log': '', 'design': d}
    return script


# --- no design loaded: 409 everywhere ----------------------------------------

NO_DESIGN_CALLS = [
    ('/api/design/undo', {}),
    ('/api/design/redo', {}),
    ('/api/design/junctions', {'wires': [], 'points': []}),
    ('/api/design/mesh-rules', {'rules': []}),
    ('/api/design/mesh-rules/propose', {'shape_ids': [0]}),
    ('/api/design/ports', {'ports': []}),
    ('/api/design/ports/propose', {'kind': 'edge', 'edge': [[0, 0], [1, 0]]}),
    ('/api/design/open-ends', {'ends': []}),
    ('/api/design/open-ends/propose', {'edge': [[0, 0], [1, 0]]}),
    ('/api/design/region', {'region': None}),
]


@pytest.mark.parametrize('url,body', NO_DESIGN_CALLS)
def test_editing_without_a_design_is_409(client, url, body):
    """Nothing to edit before a script is loaded: the UI shows the message."""
    res = client.post(url, json=body)
    assert res.status_code == 409
    assert res.json()['detail'] == 'No design is loaded.'


@pytest.mark.parametrize('call', [
    lambda c: c.get('/api/design/states'),
    lambda c: c.post('/api/design/states', json={'name': 'x'}),
    lambda c: c.post('/api/design/states/abc/load'),
    lambda c: c.delete('/api/design/states/abc'),
])
def test_saved_states_need_a_loaded_design_409(client, call):
    """States live next to the script, so without a loaded script there is
    nowhere to list, save, load or delete them."""
    res = call(client)
    assert res.status_code == 409 and res.json()['detail'] == 'No design is loaded.'


def test_failed_load_does_not_count_as_loaded_for_states(client, design):
    """A current result with ok=False is treated as no design."""
    design_loader._current = {'ok': False, 'script_path': str(design), 'log': ''}
    assert client.get('/api/design/states').status_code == 409


# --- loaded design, invalid request: 400 -------------------------------------

def test_unknown_boolean_op_is_400(client, design):
    res = client.post('/api/design/boolean', json={'op': 'xor', 'ids': [0, 1]})
    assert res.status_code == 400 and 'Unknown operation' in res.json()['detail']


def test_invalid_edits_leave_no_undo_step(client, design):
    """A rejected edit must not push history: undo has nothing to go back to."""
    assert client.post('/api/design/boolean', json={'op': 'xor', 'ids': [0]}).status_code == 400
    assert client.post('/api/design/mesh-rules', json={'rules': [{'objects': []}]}).status_code == 400
    assert client.post('/api/design/undo').json()['can_undo'] is False


def test_undo_and_redo_with_empty_history_are_noops(client, design):
    """Undo/redo at the end of the history return the current design as is."""
    for url in ('/api/design/undo', '/api/design/redo'):
        res = client.post(url)
        assert res.status_code == 200
        assert res.json()['can_undo'] is False and res.json()['can_redo'] is False
        assert len(res.json()['design']['shapes']) == 2


def test_junction_wire_needs_two_points_400(client, design):
    res = client.post('/api/design/junctions', json={'wires': [{'id': 'w', 'points': [[0, 0]]}], 'points': []})
    assert res.status_code == 400 and 'at least two points' in res.json()['detail']


def test_mesh_rule_without_objects_400(client, design):
    res = client.post('/api/design/mesh-rules', json={'rules': [{'name': 'r', 'objects': []}]})
    assert res.status_code == 400 and 'has no objects' in res.json()['detail']


def test_mesh_propose_unknown_shapes_400(client, design):
    """Ids that are not metal shapes of the design give nothing to mesh."""
    res = client.post('/api/design/mesh-rules/propose', json={'shape_ids': [99]})
    assert res.status_code == 400 and 'Select metal shapes' in res.json()['detail']


def test_mesh_propose_for_a_cutout_is_a_gap_rule(client, design):
    """Selecting only a cutout proposes a 'gap' rule (the metal-free ring
    between the pad and the cutout edge), one per layer."""
    res = client.post('/api/design/mesh-rules/propose', json={'shape_ids': [1]})
    assert res.status_code == 200
    (rule,) = res.json()
    assert rule['kind'] == 'gap' and rule['layer'] == 1 and rule['length_um'] > 0


def test_ports_invalid_kind_400(client, design):
    res = client.post('/api/design/ports', json={'ports': [{'kind': 'banana', 'name': 'p1'}]})
    assert res.status_code == 400 and 'kind must be lumped or wave' in res.json()['detail']


def test_port_propose_zero_length_edge_400(client, design):
    res = client.post('/api/design/ports/propose', json={'kind': 'edge', 'edge': [[0, 0], [0, 0]]})
    assert res.status_code == 400 and 'no length' in res.json()['detail']


def test_open_end_propose_zero_length_edge_400(client, design):
    res = client.post('/api/design/open-ends/propose', json={'edge': [[0, 0], [0, 0]]})
    assert res.status_code == 400 and 'no length' in res.json()['detail']


def test_open_end_duplicate_names_400(client, design):
    end = {'edge': [[1, 0], [1, 1]], 'normal': [1, 0], 'name': 'o'}
    res = client.post('/api/design/open-ends', json={'ends': [end, end]})
    assert res.status_code == 400 and 'named o' in res.json()['detail']


def test_region_unknown_method_400_and_design_unchanged(client, design):
    res = client.post('/api/design/region', json={'region': {'method': 'circle'}})
    assert res.status_code == 400 and 'Unknown region method' in res.json()['detail']
    assert client.get('/api/design/current').json()['region'] is None


def test_region_full_or_null_clears_the_region(client, design):
    """{"method": "full"} and null both mean whole chip."""
    for spec in (None, {'method': 'full'}):
        body = client.post('/api/design/region', json={'region': spec}).json()
        assert body['region'] is None and len(body['design']['shapes']) == 2


# --- clear -------------------------------------------------------------------

def test_clear_forgets_design_and_history(client, design):
    client.post('/api/design/boolean', json={'op': 'ground', 'ids': [0]})
    assert client.post('/api/design/clear').status_code == 204
    assert client.get('/api/design/current').json() is None
    assert client.post('/api/design/undo').status_code == 409


# --- file dialog -------------------------------------------------------------

def test_pick_file_dialog_failure_is_500_with_message(client, monkeypatch):
    def boom():
        raise RuntimeError('no display')
    monkeypatch.setattr(file_dialog, 'pick_python_file', boom)
    res = client.post('/api/design/pick-file')
    assert res.status_code == 500 and 'Could not open file dialog: no display' in res.json()['detail']


# --- saved states ------------------------------------------------------------

def test_save_state_disk_error_400(client, design, monkeypatch):
    """A disk problem while saving is reported, not a server crash."""
    def boom(*a, **k):
        raise OSError('disk full')
    monkeypatch.setattr(design_states, 'save', boom)
    res = client.post('/api/design/states', json={'name': 'x'})
    assert res.status_code == 400 and 'Could not save the state: disk full' in res.json()['detail']


def test_state_saved_without_session_bits(client, design):
    """undo/redo flags, the whole-chip copy and log are per-session: not stored."""
    sid = client.post('/api/design/states', json={'name': 'first', 'note': 'n'}).json()['id']
    rec = design_states.read(str(design), sid)
    assert rec['note'] == 'n'
    assert not {'can_undo', 'can_redo', 'full_design', 'log', 'traceback'} & set(rec['result'])


def test_load_state_with_snapshot_without_design_400(client, design):
    """A state whose snapshot has no design cannot be restored."""
    folder = design_states.states_dir(str(design))
    folder.mkdir(parents=True)
    (folder / 'bad.json').write_text('{"id": "bad", "name": "bad", "result": {"ok": false}}', encoding='utf-8')
    res = client.post('/api/design/states/bad/load')
    assert res.status_code == 400 and 'Could not load the state' in res.json()['detail']


def test_load_state_with_corrupt_record_400(client, design):
    folder = design_states.states_dir(str(design))
    folder.mkdir(parents=True)
    (folder / 'bad.json').write_text('{"id": "bad"', encoding='utf-8')
    assert client.post('/api/design/states/bad/load').status_code == 400


def test_unknown_or_malformed_state_id_404(client, design):
    assert client.post('/api/design/states/nope/load').status_code == 404
    res = client.delete('/api/design/states/nope')
    assert res.status_code == 404 and 'no longer exists' in res.json()['detail']
    assert client.delete('/api/design/states/bad%20id').status_code == 404
