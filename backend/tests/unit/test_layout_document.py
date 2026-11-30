"""The Design tab document (services/layout/document.py): validation and the order
in which snap-connected instances are placed.

Rules: ids are identifiers and not reserved script names; a port joins at most
one connection; an instance is moved by at most one snap connection and snaps
may not form a loop; layout tools place at multiples of 90 degrees, Metal at any.
"""
import pytest

from backend.services.layout import document as docmod
from backend.services.layout.document import LayoutDocError


def _doc(**kw):
    base = {'tool': 'gdsfactory', 'name': 'chip',
            'instances': [{'id': 'A', 'component': 'x'}, {'id': 'B', 'component': 'y'}, {'id': 'C', 'component': 'z'}],
            'connections': []}
    base.update(kw)
    return base


def _conn(cid, a, pa, b, pb, kind='snap'):
    return {'id': cid, 'a': {'instance': a, 'port': pa}, 'b': {'instance': b, 'port': pb}, 'kind': kind}


def test_defaults_are_filled():
    d = docmod.normalize({'instances': [{'id': 'A', 'component': 'x'}]})
    assert d['tool'] == 'gdsfactory' and d['name'] == 'design'
    assert d['chip'] == {'size_x': 5.0, 'size_y': 3.0}
    assert d['instances'][0] | {} == {'id': 'A', 'component': 'x', 'params': {}, 'x': 0.0, 'y': 0.0, 'rotation': 0.0, 'mirror': False}


@pytest.mark.parametrize('bad', ['1abc', 'has space', 'a-b', '', 'design', 'gf', 'class'])
def test_bad_or_reserved_instance_ids(bad):
    with pytest.raises(LayoutDocError):
        docmod.normalize(_doc(instances=[{'id': bad, 'component': 'x'}]))


def test_duplicate_instance_id():
    with pytest.raises(LayoutDocError, match='Duplicate'):
        docmod.normalize(_doc(instances=[{'id': 'A', 'component': 'x'}, {'id': 'A', 'component': 'y'}]))


def test_unknown_tool():
    with pytest.raises(LayoutDocError, match='Unknown tool'):
        docmod.normalize(_doc(tool='klayout'))


def test_rotation_multiple_of_90_for_layout_tools_but_not_metal():
    inst = [{'id': 'A', 'component': 'x', 'rotation': 45}]
    with pytest.raises(LayoutDocError, match='multiples of 90'):
        docmod.normalize(_doc(instances=inst))
    assert docmod.normalize(_doc(tool='metal', instances=inst))['instances'][0]['rotation'] == 45.0
    assert docmod.normalize(_doc(instances=[{'id': 'A', 'component': 'x', 'rotation': -90}]))['instances'][0]['rotation'] == 270.0


def test_connection_to_unknown_instance_or_itself():
    with pytest.raises(LayoutDocError, match='unknown instance'):
        docmod.normalize(_doc(connections=[_conn('c1', 'A', 'o1', 'Z', 'o1')]))
    with pytest.raises(LayoutDocError, match='to itself'):
        docmod.normalize(_doc(connections=[_conn('c1', 'A', 'o1', 'A', 'o2')]))


def test_a_port_joins_one_connection_only():
    with pytest.raises(LayoutDocError, match='already used'):
        docmod.normalize(_doc(connections=[_conn('c1', 'A', 'o1', 'B', 'o1'), _conn('c2', 'A', 'o1', 'C', 'o1')]))


def test_connection_kind_defaults_to_snap_and_is_checked():
    d = docmod.normalize(_doc(connections=[{'a': {'instance': 'A', 'port': 'p'}, 'b': {'instance': 'B', 'port': 'q'}}]))
    assert d['connections'][0]['kind'] == 'snap' and d['connections'][0]['id'] == 'c1'
    with pytest.raises(LayoutDocError, match='kind'):
        docmod.normalize(_doc(connections=[_conn('c1', 'A', 'p', 'B', 'q', kind='weld')]))


def test_placement_order_puts_parents_first():
    d = docmod.normalize(_doc(connections=[_conn('c1', 'B', 'o2', 'C', 'o1'), _conn('c2', 'A', 'o2', 'B', 'o1')]))
    order = [(s['parent'], s['child']) for s in docmod.placement_order(d)]
    assert order == [('A', 'B'), ('B', 'C')]


def test_an_instance_cannot_be_moved_by_two_snaps():
    with pytest.raises(LayoutDocError, match='two snap'):
        docmod.normalize(_doc(connections=[_conn('c1', 'A', 'o1', 'C', 'o1'), _conn('c2', 'B', 'o1', 'C', 'o2')]))


def test_snap_loop_is_rejected():
    with pytest.raises(LayoutDocError, match='loop'):
        docmod.normalize(_doc(connections=[_conn('c1', 'A', 'o1', 'B', 'o1'), _conn('c2', 'B', 'o2', 'C', 'o1'),
                                           _conn('c3', 'C', 'o2', 'A', 'o2')]))


def test_routes_do_not_constrain_placement():
    d = docmod.normalize(_doc(connections=[_conn('c1', 'A', 'o1', 'B', 'o1', 'route'), _conn('c2', 'B', 'o2', 'A', 'o2', 'route')]))
    assert docmod.placement_order(d) == [] and len(docmod.routes(d)) == 2


def test_normalize_does_not_alias_the_input():
    src = _doc(instances=[{'id': 'A', 'component': 'x', 'params': {'k': [1, 2]}}])
    d = docmod.normalize(src)
    d['instances'][0]['params']['k'].append(3)
    assert src['instances'][0]['params']['k'] == [1, 2]


def test_a_lock_is_kept_with_the_design_and_absent_otherwise():
    d = docmod.normalize({'instances': [{'id': 'A', 'component': 'x', 'locked': True}, {'id': 'B', 'component': 'y', 'locked': False}]})
    assert d['instances'][0]['locked'] is True
    assert 'locked' not in d['instances'][1]


def test_an_airbridge_remembers_the_route_it_was_put_on():
    d = docmod.normalize({'instances': [{'id': 'AB1', 'component': 'Airbridge', 'on_route': 'c3'}, {'id': 'B', 'component': 'y'}]})
    assert d['instances'][0]['on_route'] == 'c3'
    assert 'on_route' not in d['instances'][1]


def test_the_etch_bias_is_kept_only_when_there_is_one_and_must_not_be_negative():
    assert 'etch_bias' not in docmod.normalize(_doc())
    assert docmod.normalize(_doc(etch_bias=0.3))['etch_bias'] == 0.3
    assert 'etch_bias' not in docmod.normalize(_doc(etch_bias=0))
    with pytest.raises(LayoutDocError, match='negative'):
        docmod.normalize(_doc(etch_bias=-0.1))
    with pytest.raises(LayoutDocError, match='number'):
        docmod.normalize(_doc(etch_bias='x'))


# --- the save dialog (services/layout/files.py, api/layout.py) -----------------------------------------------------

@pytest.mark.parametrize('path, name', [
    ('C:/chips/qubit_a.design.json', 'qubit_a'),
    ('C:/chips/qubit_a.json', 'qubit_a'),
    ('C:/chips/Qubit A (v2).design.json', 'Qubit_A_v2'),       # spaces and brackets become underscores
    ('C:/chips/2q-chip.py', '_2q_chip'),                        # a leading digit gets an underscore
    ('C:/chips/---.design.json', 'design'),                     # nothing usable left
])
def test_the_design_name_comes_from_the_file_the_user_picked(path, name):
    from backend.services.layout import files

    assert files.design_name_of(path) == name
    assert docmod.normalize({'name': name, 'instances': []})['name'] == name   # and it is a name the document accepts


def test_pick_save_asks_the_native_dialog_and_returns_the_folder_and_name(client, monkeypatch, tmp_path):
    from backend.services import file_dialog

    asked = {}

    def fake(title, types, start, name):
        asked.update(title=title, types=types, start=start, name=name)
        return str(tmp_path / 'My Chip.design.json')

    monkeypatch.setattr(file_dialog, 'pick_save_file', fake)
    out = client.post('/api/layout/pick-save', json={'initial_dir': str(tmp_path), 'name': 'old'}).json()
    assert asked['start'] == str(tmp_path) and asked['name'] == 'old.design.json' and asked['types'] == [('Design', '*.design.json')]
    assert out == {'path': str(tmp_path / 'My Chip.design.json'), 'directory': str(tmp_path), 'name': 'My_Chip'}
    monkeypatch.setattr(file_dialog, 'pick_save_file', lambda *a: None)
    assert client.post('/api/layout/pick-save', json={}).json() == {'path': None}      # canceled
