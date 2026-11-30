"""Fine-mesh rules over HTTP, for port objects and virtual shapes
(/api/design/mesh-rules, /api/design/mesh-rules/propose, /api/sim/export-gds).

  POST /mesh-rules/propose {objects: [[type, id], ...]}   one 'port' rule per wave port / lumped port /
                                                          junction ('port' / 'jj' ids), sized from the object
  POST /mesh-rules/propose {shape_ids: [virtual id]}      an open end's gap -> a gap rule on
                                                          ('open end', name); a junction wire -> a metal rule
                                                          on ('jj', wire name) (ids from design.virtual_shapes)
  POST /mesh-rules          the full list; a port rule is stored (window preview for a wave port) and comes
                            back in the response and in GET /current
  400 with the message for an unknown object; the design is untouched.
  POST /api/sim/export-gds  the GDS of a design with port / wire / open-end rules (junction sheet length in
                            the summary).
"""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'unit'))
import test_port_mesh as pm  # noqa: E402

from backend.services import design_loader, mesh_rules, open_ends  # noqa: E402


@pytest.fixture
def design(tmp_path):
    d = pm._design()
    prop = open_ends.propose(d, [[-0.5, -0.005], [-0.5, 0.005]])
    d = {**d, 'open_ends': open_ends.normalize([{**prop, 'name': 'open1', 'id': 'o1'}], d)}
    script = tmp_path / 'chip.py'
    script.write_text('# chip', encoding='utf-8')
    design_loader._current = {'ok': True, 'script_path': str(script), 'log': '', 'design': d}
    return d


def test_propose_port_objects(client, design):
    res = client.post('/api/design/mesh-rules/propose', json={'objects': [['port', 'p1'], ['port', 'p2'], ['jj', 'j1']]})
    assert res.status_code == 200
    rules = res.json()
    assert [(r['kind'], r['shapes']) for r in rules] == [('port', [['port', 'p1']]), ('port', [['port', 'p2']]),
                                                         ('port', [['jj', 'j1']])]
    assert [r['length_um'] for r in rules] == pytest.approx([3.0, 10.0, 1.5])
    assert rules[0]['label'] == 'wave port: W1'


def test_propose_an_unknown_port_object_is_400(client, design):
    res = client.post('/api/design/mesh-rules/propose', json={'objects': [['port', 'nope']]})
    assert res.status_code == 400 and 'Select wave ports' in res.json()['detail']


def test_propose_for_virtual_shapes_by_id(client, design):
    shapes = {s['element']: s['id'] for s in client.get('/api/design/current').json()['design']['virtual_shapes']}
    assert set(shapes) == {'open1', 'wire1'}
    (gap,) = client.post('/api/design/mesh-rules/propose', json={'shape_ids': [shapes['open1']]}).json()
    assert gap['kind'] == 'gap' and gap['shapes'] == [['open end', 'open1']]
    (wire,) = client.post('/api/design/mesh-rules/propose', json={'shape_ids': [shapes['wire1']]}).json()
    assert wire['kind'] == 'metal' and wire['shapes'] == [['jj', 'wire1']]


def test_a_port_rule_round_trips_through_the_rule_list(client, design):
    (prop,) = client.post('/api/design/mesh-rules/propose', json={'objects': [['port', 'p1']]}).json()
    rule = {**prop, 'id': 'a', 'name': 'mesh_W1', 'length_um': 2.5, 'length_edited': True, 'left_um': 3}
    res = client.post('/api/design/mesh-rules', json={'rules': [rule]})
    assert res.status_code == 200, res.text
    (stored,) = res.json()['design']['mesh_rules']
    assert (stored['kind'], stored['shapes'], stored['length_um'], stored['length_edited'], stored['left_um']) == (
        'port', [['port', 'p1']], 2.5, True, 3.0)
    assert stored['window_preview']
    # Sending the stored list back changes nothing, and a reload of the page sees it.
    again = client.post('/api/design/mesh-rules', json={'rules': res.json()['design']['mesh_rules']}).json()
    assert again['design']['mesh_rules'] == res.json()['design']['mesh_rules']
    assert client.get('/api/design/current').json()['design']['mesh_rules'][0]['name'] == 'mesh_W1'
    # Two edits, two undos: back to no rules.
    client.post('/api/design/undo')
    assert client.post('/api/design/undo').json()['design'].get('mesh_rules', []) == []


def test_a_port_rule_with_an_unknown_type_or_bad_length_is_400_and_leaves_the_design(client, design):
    bad = {'kind': 'port', 'shapes': [['cable', 'x']], 'length_um': 2}
    assert 'unknown port object type' in client.post('/api/design/mesh-rules', json={'rules': [bad]}).json()['detail']
    assert client.post('/api/design/mesh-rules', json={'rules': [{**bad, 'shapes': [['port', 'p1']],
                                                                  'length_um': 0}]}).status_code == 400
    assert client.get('/api/design/current').json()['design'].get('mesh_rules', []) == []


def test_export_gds_with_port_wire_and_gap_rules(client, design, tmp_path):
    rules = mesh_rules.normalize([
        {'id': 'a', 'name': 'rw', 'kind': 'port', 'shapes': [['port', 'p1']], 'length_um': 3},
        {'id': 'b', 'name': 'rj', 'kind': 'port', 'shapes': [['jj', 'j1']], 'length_um': 1.5},
        {'id': 'c', 'name': 'rwire', 'shapes': [['jj', 'wire1']], 'length_um': 2, 'band': False},
        {'id': 'd', 'name': 'rgap', 'kind': 'gap', 'shapes': [['open end', 'open1']], 'length_um': 2}], design)
    client.post('/api/design/mesh-rules', json={'rules': rules})
    res = client.post('/api/sim/export-gds', json={'settings': {'model': {'project_name': 'chip', 'project_dir': str(tmp_path),
                                                                   'gds_file': '', 'top_cell': 'TOP',
                                                                   'ground_as_metal': True, 'junction_layer': 14}}})
    assert res.status_code == 200, res.text
    sm = res.json()
    assert [j['mesh_um'] for j in sm['junctions']] == [1.5]
    assert [g['mesh_um'] for g in sm['mesh_gaps']['1']] == [2.0]
    assert [b['rule'] for b in sm['mesh_bands']['1']] == ['rwire r1', 'rwire r2']
