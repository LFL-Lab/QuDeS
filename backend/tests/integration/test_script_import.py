"""Importing a design script into the Design tab (services/layout/script_import.py).

Rules: the tool is read from the code; what the library has comes in editable - components with the script's options /
settings where the script put them, Metal routes as connections between their pins - and is checked by rebuilding it; a
class or cell the library lacks, or one the library draws differently, comes in as the script's own polygons, with why.
"""
import json
from pathlib import Path

import pytest

from backend.services import script_kind
from backend.services.layout import manager, script_import

FIXTURES = Path(__file__).resolve().parents[1] / 'fixtures' / 'scripts'


def _available(tool):
    return manager.status().get(tool, {}).get('available')


def test_the_tool_is_read_from_the_code(tmp_path):
    cases = {'import gdsfactory as gf\n': 'gdsfactory', 'import gdswell as gw\n': 'gdswell', 'from qpdk import PDK\n': 'gdsfactory',
             'from qiskit_metal import designs\n': 'metal', '# qudes: gdsfactory\nimport helpers\n': 'gdsfactory'}
    for i, (src, tool) in enumerate(cases.items()):
        p = tmp_path / f's{i}.py'
        p.write_text(src)
        assert script_kind.tool_of(p) == tool, src


def test_a_script_that_is_not_python_or_fails_says_why(tmp_path):
    with pytest.raises(script_import.ScriptImportError, match='Not a Python script'):
        script_import.import_script(str(tmp_path / 'x.gds'))
    bad = tmp_path / 'bad.py'
    bad.write_text('from qiskit_metal import designs\nraise RuntimeError("boom")\n')
    if _available('metal'):
        with pytest.raises(script_import.ScriptImportError, match='boom'):
            script_import.import_script(str(bad))


@pytest.mark.skipif(not _available('metal'), reason='Qiskit Metal is not installed')
def test_a_metal_script_comes_in_editable_with_its_route_and_its_own_class_as_polygons():
    r = script_import.import_script(str(FIXTURES / 'metal_two_qubits.py'))
    doc, rep = r['doc'], r['report']
    assert rep['tool'] == 'metal' and doc['tool'] == 'metal' and doc['chip'] == {'size_x': 6.0, 'size_y': 4.0}
    assert rep['editable'] == ['Q1', 'Q2']
    q1, q2 = (next(i for i in doc['instances'] if i['id'] == n) for n in ('Q1', 'Q2'))
    assert (q1['component'], q1['x'], q1['y'], q1['params']['pad_width']) == ('TransmonPocket', -1.5, 0.0, '400um')
    assert (q2['x'], q2['rotation']) == (1.5, 180.0)
    (bus,) = doc['connections']
    assert (bus['a'], bus['b']) == ({'instance': 'Q1', 'port': 'a'}, {'instance': 'Q2', 'port': 'b'})
    assert bus['params'].items() >= {'style': 'meander', 'total_length': '5mm', 'fillet': '50um', 'trace_width': '12um'}.items()
    assert rep['drawn_differently'] == ['bus']  # the Design tab's meander, not RouteMeander's
    assert rep['polygons'] == [{'id': 'mark', 'why': 'Marker is not in the library'}]
    mark = next(i for i in doc['instances'] if i['id'] == 'mark')
    assert mark['component'] == 'ImportedPolygons' and (mark['x'], mark['y']) == (0.0, 1.5)
    shapes = json.loads(mark['params']['shapes'])['shapes']
    assert shapes[0]['role'] == '1/0'
    xs = [p[0] for ring in shapes[0]['polygons'][0] for p in ring]
    assert (min(xs), max(xs)) == pytest.approx((-50, 50))  # 100 um square, relative to where it was put


@pytest.mark.parametrize('tool', ['gdsfactory', 'gdswell'])
def test_a_design_tab_script_comes_back_as_it_was(tool, tmp_path):
    if not _available(tool):
        pytest.skip(f'{tool} is not installed')
    lib = [c['name'] for c in manager.library(tool)]
    picks = [n for n in ('straight', 'bend_circular', 'rectangle') if n in lib]
    assert picks, f'{tool} has none of the three cells this test places'
    doc = {'tool': tool, 'name': 'rt', 'chip': {'size_x': 3, 'size_y': 2}, 'connections': [],
           'instances': [{'id': f'P{i}', 'component': n, 'params': {}, 'x': -1 + i * 0.7, 'y': 0.2 * i, 'rotation': 90 * i, 'mirror': i == 2}
                         for i, n in enumerate(picks)]}
    path = tmp_path / 'rt.py'
    path.write_text(manager.script(doc), encoding='utf-8')
    r = script_import.import_script(str(path))
    assert r['report']['tool'] == tool and r['report']['polygons'] == []
    def pose(i):
        # a mirrored part may come back as the same placement written the other way round (mirror + 180 = flip in y)
        turn = i['rotation'] % 180 if i['mirror'] else i['rotation'] % 360
        return (i['component'], round(i['x'], 6), round(i['y'], 6), turn, bool(i['mirror']))

    got = sorted(pose(i) for i in r['doc']['instances'])
    want = sorted(pose(i) for i in doc['instances'])
    assert got == want


@pytest.mark.skipif(not _available('gdsfactory'), reason='gdsfactory is not installed')
def test_a_cell_the_library_lacks_and_polygons_drawn_in_the_top_cell_come_in_as_polygons(tmp_path):
    p = tmp_path / 'mine.py'
    p.write_text(
        'import gdsfactory as gf\n'
        '@gf.cell\n'
        'def blob(size: float = 30) -> gf.Component:\n'
        '    c = gf.Component()\n'
        '    c.add_polygon([(0, 0), (size, 0), (0, size)], layer=(1, 0))\n'
        '    return c\n'
        'c = gf.Component()\n'
        'r = c << blob(40)\n'
        'r.dmove((100, 50))\n'
        'c.add_polygon([(0, 0), (10, 0), (10, 10), (0, 10)], layer=(2, 0))\n', encoding='utf-8')
    r = script_import.import_script(str(p))
    whys = {x['id']: x['why'] for x in r['report']['polygons']}
    assert any('blob' in w for w in whys.values()) and 'drawn' in whys
    blob = next(i for i in r['doc']['instances'] if 'blob' in i['id'])
    assert (blob['component'], round(blob['x'], 6), round(blob['y'], 6)) == ('imported_polygons', 0.1, 0.05)
