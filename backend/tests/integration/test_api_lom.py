"""/api/lom/analyze: the LOM analysis of a capacitance matrix."""
import json

EXPORT = '''Setup1:LastAdaptive
Problem Type:  C
C Units:fF, G Units:mSie

Capacitance Matrix
\tpad_a\tpad_b\t
pad_a\t7.0E+01\t-1.0E+01
pad_b\t-1.0E+01\t7.0E+01
'''


def test_analyze_a_loaded_matrix_with_its_circuit_hints(client, tmp_path):
    f = tmp_path / 'Q3D_capacitance.txt'
    f.write_text(EXPORT, encoding='utf-8')
    (tmp_path / 'Q3D_circuit.json').write_text(json.dumps({
        'nets': ['pad_a', 'pad_b'],
        'junctions': [{'name': 'Q1_jj', 'a': 'pad_a', 'b': 'pad_b', 'lj': '12nH', 'cj': '0fF'}],
    }), encoding='utf-8')
    loaded = client.post('/api/modules/lom/load', json={'path': str(f)}).json()
    res = client.post('/api/lom/analyze', json={
        'nets': loaded['nets'], 'matrix': loaded['matrix'], 'unit': loaded['unit'],
        'junctions': loaded['junctions'],
    })
    assert res.status_code == 200, res.text
    body = res.json()
    assert len(body['modes']) == 1 and body['free_coordinates'] == 1
    assert 3 < body['modes'][0]['f_ghz'] < 8
    assert abs(body['junctions'][0]['c_sigma_ff'] - (10 + 60 / 2)) < 1e-9


def test_analyze_without_a_junction_is_400(client):
    res = client.post('/api/lom/analyze', json={'nets': ['a'], 'matrix': [[50]], 'junctions': []})
    assert res.status_code == 400 and 'junction' in res.json()['detail']


def test_analyze_needs_matrix_matching_nets(client):
    res = client.post('/api/lom/analyze', json={'nets': ['a', 'b'], 'matrix': [[50]], 'junctions': []})
    assert res.status_code == 400


def test_analyze_rejects_malformed_body_422(client):
    """Schema errors (nets/matrix missing) are FastAPI validation, 422."""
    assert client.post('/api/lom/analyze', json={'nets': ['a']}).status_code == 422
