"""Attachments: a snap that holds its child a gap off the parent's pin or edge, facing it (touch) or in line with it (flush),
and that can hold a component without a pin by an edge of its own (edge_anchor.check_attachment, engine_metal._snap_pose).
Real Qiskit Metal builds, in this process."""
import pytest
from shapely.geometry import Polygon

from backend.services.layout import document as docmod
from backend.services.layout import engine_metal as em
from backend.tests.unit import route_taper_class


def _rect(iid, x=0.0, y=0.0, w=100, h=60, sub=True, rot=0):
    return {'id': iid, 'component': 'Rectangle', 'x': x, 'y': y, 'rotation': rot, 'mirror': False,
            'params': {'width': f'{w}um', 'height': f'{h}um', 'subtract': sub}}


def _edge(angle, along=0.0, element='rectangle'):
    return {'element': element, 'angle': angle, 'level': 0, 'piece': 0, 'along': along}


def _doc(instances, connections, tool='metal'):
    return docmod.normalize({'tool': tool, 'name': 'att', 'chip': {'size_x': 2, 'size_y': 2},
                             'instances': instances, 'connections': connections})


def _attach(parent, parent_angle, child, child_angle, **params):
    return {'id': f'{child}_on_{parent}', 'kind': 'snap', 'a': {'instance': parent, 'port': 'edge:rectangle'},
            'b': {'instance': child, 'port': 'edge:rectangle'},
            'params': {'edge': _edge(parent_angle), 'child_edge': _edge(child_angle), **params}}


def _bounds(result, iid):
    polys = [Polygon(p[0]) for s in result['design']['shapes'] if s['component'] == iid for p in s['polygons']]
    x0 = min(p.bounds[0] for p in polys); y0 = min(p.bounds[1] for p in polys)
    x1 = max(p.bounds[2] for p in polys); y1 = max(p.bounds[3] for p in polys)
    return [round(v * 1000, 4) for v in (x0, y0, x1, y1)]  # um


def test_a_pocket_held_by_its_edge_touches_the_other_a_gap_off_and_follows_it():
    # R2 (40 x 20 um) by its left edge on R1's right edge (100 x 60 um at the origin), 5 um off
    doc = _doc([_rect('R1'), _rect('R2', w=40, h=20)], [_attach('R1', 0, 'R2', 180, gap=0.005)])
    out = em.build(doc)
    assert out['errors'] == {} and _bounds(out, 'R2') == [55.0, -10.0, 95.0, 10.0]
    assert out['instances']['R2']['placed_by'] == 'R2_on_R1'
    hold = next(c for c in out['connections'] if c['id'] == 'R2_on_R1')['hold']
    assert (hold['x'], hold['angle'], hold['gap']) == (pytest.approx(0.05), pytest.approx(0), 0.005)
    # R1 wider: R2 goes with its edge
    doc = _doc([_rect('R1', w=160), _rect('R2', w=40, h=20)], [_attach('R1', 0, 'R2', 180, gap=0.005)])
    assert _bounds(em.build(doc), 'R2') == [85.0, -10.0, 125.0, 10.0]


def test_flush_puts_the_edges_in_one_line_with_both_shapes_on_one_side():
    # R2's right edge in line with R1's right edge (both facing +x): R2 inside R1's side of the line
    doc = _doc([_rect('R1'), _rect('R2', w=40, h=20)], [_attach('R1', 0, 'R2', 0, face='flush')])
    b = _bounds(em.build(doc), 'R2')
    assert b[2] == pytest.approx(50.0) and b[0] == pytest.approx(10.0)
    # and an edge facing another way: the child turns so its edge faces the parent's way (R2's top edge on R1's right edge)
    doc = _doc([_rect('R1'), _rect('R2', w=40, h=20)], [_attach('R1', 0, 'R2', 90, face='flush')])
    out = em.build(doc)
    assert out['instances']['R2']['rotation'] == pytest.approx(270) and _bounds(out, 'R2')[2] == pytest.approx(50.0)


@pytest.fixture
def tapers(tmp_path, monkeypatch):
    import sys

    path = list(sys.path)
    yield route_taper_class.install(tmp_path, monkeypatch)
    sys.path[:] = path
    route_taper_class.remove()


def test_a_pin_snap_can_have_a_gap(tapers):
    # two pieces of a two-pin component of the test's own (a taper), the second held 10 um off the first's end pin
    taper = lambda iid, x=0.0: {'id': iid, 'component': 'QtTaper', 'x': x, 'y': 0, 'rotation': 0, 'mirror': False, 'params': {}}
    doc = _doc([taper('T1'), taper('T2', 1.0)], [{'id': 'c1', 'kind': 'snap', 'a': {'instance': 'T1', 'port': 'end'},
                                                   'b': {'instance': 'T2', 'port': 'start'}, 'params': {'gap': 0.01}}])
    out = em.build(doc)
    pa = next(p for p in out['instances']['T2']['ports'] if p['name'] == 'start')
    pb = next(p for p in out['instances']['T1']['ports'] if p['name'] == 'end')
    assert pa['x'] - pb['x'] == pytest.approx(0.01) and pa['y'] == pytest.approx(pb['y'])


def test_the_document_checks_attachments():
    rects = [_rect('R1'), _rect('R2')]
    with pytest.raises(docmod.LayoutDocError, match='child_edge'):
        _doc(rects, [{'id': 'c1', 'kind': 'snap', 'a': {'instance': 'R1', 'port': 'edge:rectangle'},
                      'b': {'instance': 'R2', 'port': 'edge:rectangle'}, 'params': {'edge': _edge(0)}}])
    with pytest.raises(docmod.LayoutDocError, match='touch'):
        _doc(rects, [_attach('R1', 0, 'R2', 180, face='sideways')])
    with pytest.raises(docmod.LayoutDocError, match='Qiskit Metal'):
        _doc(rects, [_attach('R1', 0, 'R2', 180, gap=0.005)], tool='gdsfactory')
    d = _doc(rects, [_attach('R1', 0, 'R2', 180, gap=0.005, face='touch')])
    assert d['connections'][0]['params'] == {'edge': _edge(0), 'gap': 0.005, 'child_edge': _edge(180)}  # touch is the default
