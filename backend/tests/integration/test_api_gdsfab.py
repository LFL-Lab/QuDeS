"""/api/gdsfab: open / new / view / one edit endpoint / undo / save, over HTTP."""
import pytest
from fastapi.testclient import TestClient

from backend.main import app

client = TestClient(app)


@pytest.fixture
def doc():
    d = client.post('/api/gdsfab/new', json={'name': 'TOP'}).json()
    yield d
    client.delete(f"/api/gdsfab/{d['id']}")


def op(doc, opname, **args):
    return client.post(f"/api/gdsfab/{doc['id']}/op", json={'op': opname, 'args': args})


def test_new_layout_then_draw_view_and_boolean(doc):
    assert doc['top_cells'] == ['TOP']
    assert op(doc, 'draw', cell_name='TOP', layer_key='1/0', kind='box', pts=[[0, 0], [10, 10]]).status_code == 200
    op(doc, 'draw', cell_name='TOP', layer_key='2/0', kind='box', pts=[[5, 5], [15, 15]])
    r = op(doc, 'boolean', cell_name='TOP', a='1/0', b='2/0', op='and', target='3/0')
    assert r.status_code == 200 and r.json()['result'] == 1
    view = client.get(f"/api/gdsfab/{doc['id']}/view", params={'cell': 'TOP'}).json()
    assert sorted(view['shapes']) == ['1/0', '2/0', '3/0'] and view['bbox'] == [0, 0, 15, 15]


def test_errors_are_400_with_the_reason(doc):
    r = op(doc, 'cell_delete', name='NOPE')
    assert r.status_code == 400 and 'no cell' in r.json()['detail']
    assert op(doc, 'explode').status_code == 400
    assert 'Bad arguments' in op(doc, 'cell_add', nom='x').json()['detail']
    assert client.get('/api/gdsfab/zzz').status_code == 400
    assert client.get(f"/api/gdsfab/{doc['id']}/view", params={'cell': 'X'}).status_code == 400


def test_undo_redo_and_save_open_round_trip(doc, tmp_path):
    op(doc, 'layer_add', layer=4, datatype=0, name='Nb')
    undone = client.post(f"/api/gdsfab/{doc['id']}/undo").json()
    assert undone['changed'] and undone['layers'] == []
    assert client.post(f"/api/gdsfab/{doc['id']}/redo").json()['layers'][0]['name'] == 'Nb'
    op(doc, 'draw', cell_name='TOP', layer_key='4/0', kind='box', pts=[[0, 0], [1, 1]])
    saved = client.post(f"/api/gdsfab/{doc['id']}/save", json={'path': str(tmp_path / 'a.gds')}).json()
    assert saved['saved'].endswith('a.gds') and not saved['dirty']
    reopened = client.post('/api/gdsfab/open', json={'path': saved['saved']}).json()
    assert reopened['layers'][0]['name'] == 'Nb' and reopened['id'] != doc['id']
    client.delete(f"/api/gdsfab/{reopened['id']}")
    assert client.post('/api/gdsfab/open', json={'path': str(tmp_path / 'x.gds')}).status_code == 400
    assert client.post(f"/api/gdsfab/{doc['id']}/save", json={}).json()['saved'].endswith('a.gds')  # saves in place


def test_pick_dialogs_return_the_chosen_path_or_an_error(monkeypatch):
    from backend.services import file_dialog
    monkeypatch.setattr(file_dialog, 'pick_file', lambda *a, **k: 'C:/x/a.gds')
    monkeypatch.setattr(file_dialog, 'pick_save_file', lambda *a, **k: 'C:/x/b.gds')
    assert client.post('/api/gdsfab/pick-open', json={}).json() == {'path': 'C:/x/a.gds'}
    assert client.post('/api/gdsfab/pick-save', json={'name': 'b.gds'}).json() == {'path': 'C:/x/b.gds'}

    def boom(*a, **k):
        raise RuntimeError('no display')
    monkeypatch.setattr(file_dialog, 'pick_file', boom)
    assert client.post('/api/gdsfab/pick-open', json={}).status_code == 500
