"""Edge snaps (edge_anchor.py): a pin held on an edge of another component's metal or gap, found again at every build - so a
junction cut-out on the end of a qubit's arm stays on it when the arm gets shorter, and the one on the ground stays on the gap's
edge when the gap widens (the junction between them then spans the wider gap). The cut-out is a small one of the test's own
(QtEdgeCut: a box behind its pin `edge`, cutting the metal it sits on)."""
import math
import sys
import textwrap

import pytest

from backend.services.layout import document as docmod
from backend.services.layout import edge_anchor, metal_custom

EDGE_CUT = '''
from qiskit_metal import draw
from qiskit_metal.toolbox_python.attr_dict import Dict
from qiskit_metal.qlibrary.core import QComponent


class QtEdgeCut(QComponent):
    """A cut-out behind its pin `edge` (on the origin, pointing +x out of the metal)."""
    default_options = Dict(depth='2um', height='2um')
    QUDES_CUTS_METAL = True

    def make(self):
        p = self.p
        box = draw.box(-p.depth, -p.height / 2, 0, p.height / 2)
        pin = draw.LineString([(0, p.height / 2), (0, -p.height / 2)])
        box, pin = draw.translate(draw.rotate([box, pin], p.orientation, origin=(0, 0)), p.pos_x, p.pos_y)
        self.add_qgeometry('poly', {'cutout': box}, subtract=True, layer=p.layer)
        self.add_pin('edge', pin.coords, p.height, input_as_norm=False)
'''


@pytest.fixture(autouse=True)
def _edge_cut(tmp_path, monkeypatch):
    folder = tmp_path / 'metal'
    folder.mkdir()
    (folder / 'qudes_t_edgecut.py').write_text(textwrap.dedent(EDGE_CUT), encoding='utf-8')
    monkeypatch.setattr(metal_custom, 'custom_dirs', lambda: [metal_custom.INTERNAL_DIR, folder])
    path = list(sys.path)
    yield
    sys.path[:] = path
    sys.modules.pop('qudes_t_edgecut', None)


def _box(x0, y0, x1, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]


# a plus: arms 0.2 long, 0.02 wide
PLUS = [[[(0.2, -0.01), (0.2, 0.01), (0.01, 0.01), (0.01, 0.2), (-0.01, 0.2), (-0.01, 0.01), (-0.2, 0.01), (-0.2, -0.01),
          (-0.01, -0.01), (-0.01, -0.2), (0.01, -0.2), (0.01, -0.01)]]]


def test_the_edges_facing_a_way_by_line_the_outermost_first():
    lines = edge_anchor.levels(PLUS, 0)
    assert [round(line['offset'], 9) for line in lines] == [0.2, 0.01]
    assert lines[0]['pieces'] == [(-0.01, 0.01)]  # the arm's end
    assert [tuple(round(v, 9) for v in p) for p in lines[1]['pieces']] == [(-0.2, -0.01), (0.01, 0.2)]  # the two arms' sides


def test_the_point_is_the_middle_of_the_stretch_moved_along_it():
    spec = {'element': 'm', 'angle': 0, 'level': 0, 'piece': 0, 'along': 0}
    (x, y), n, width = edge_anchor.point(PLUS, spec)
    assert (round(x, 9), round(y, 9), n, round(width, 9)) == (0.2, 0.0, (1.0, 0.0), 0.02)
    (x, y), _n, _w = edge_anchor.point(PLUS, {**spec, 'level': 1, 'piece': 1, 'along': 0.005})
    assert (round(x, 9), round(y, 9)) == (0.01, 0.11)
    (x, y), n, _w = edge_anchor.point(PLUS, {**spec, 'angle': 270})  # the bottom arm's end
    assert (round(x, 9), round(y, 9)) == (0.0, -0.2) and n[1] == pytest.approx(-1)


def test_a_holes_edges_face_into_the_hole():
    frame = [[_box(0, 0, 1, 1), list(reversed(_box(0.4, 0.4, 0.6, 0.6)))]]
    assert [round(line['offset'], 9) for line in edge_anchor.levels(frame, 0)] == [1.0, 0.4]  # the outside, then the hole's left side


def test_the_ring_direction_does_not_matter():
    assert edge_anchor.levels([[list(reversed(PLUS[0][0]))]], 0) == edge_anchor.levels(PLUS, 0)


def test_with_no_edge_facing_that_way_the_furthest_corner():
    octagon = [[[(math.cos(math.radians(22.5 + 45 * k)), math.sin(math.radians(22.5 + 45 * k))) for k in range(8)]]]
    # its edges face 0, 45, 90... degrees: none faces 10, so the corner furthest that way, the one at 22.5 degrees
    (x, y), _n, width = edge_anchor.point(octagon, {'element': 'm', 'angle': 10, 'level': 0, 'piece': 0, 'along': 0})
    assert width == 0 and (x, y) == pytest.approx((math.cos(math.radians(22.5)), math.sin(math.radians(22.5))))


def test_a_level_that_is_not_there_says_the_edge_is_gone():
    with pytest.raises(ValueError, match='gone'):
        edge_anchor.point(PLUS, {'element': 'm', 'angle': 0, 'level': 5, 'piece': 0, 'along': 0})


def test_the_frame_of_a_turned_and_mirrored_component_both_ways():
    pose = {'x': 1.0, 'y': 2.0, 'rotation': 90.0, 'mirror': True}
    for p in [(0.3, 0.1), (-0.2, 0.5)]:
        back = edge_anchor.to_local(pose, edge_anchor.to_world(pose, p))
        assert back == pytest.approx(p)
    assert edge_anchor.to_world(pose, (0, 1), direction=True) == pytest.approx((1, 0))  # mirrored: +y is -y, turned 90: +x


# --- the document ---

def _doc(connections, instances=None):
    return {'tool': 'metal', 'name': 't', 'chip': {'size_x': 2, 'size_y': 2}, 'connections': connections,
            'instances': instances or [{'id': 'Q', 'component': 'TransmonCross', 'x': 0, 'y': 0, 'rotation': 0, 'params': {}},
                                       {'id': 'J1', 'component': 'QtEdgeCut', 'x': 0.5, 'y': 0.5, 'rotation': 0, 'params': {}},
                                       {'id': 'J2', 'component': 'QtEdgeCut', 'x': 0.6, 'y': 0.5, 'rotation': 0, 'params': {}}]}


EDGE = {'element': 'cross', 'angle': 270, 'level': 0, 'piece': 0, 'along': 0}
GAP = {'element': 'cross_etch', 'angle': 270, 'level': 0, 'piece': 0, 'along': 0}


def _edge_snap(cid, child, spec):
    return {'id': cid, 'kind': 'snap', 'a': {'instance': 'Q', 'port': f"edge:{spec['element']}"}, 'b': {'instance': child, 'port': 'edge'},
            'params': {'edge': spec}}


def test_a_document_keeps_an_edge_snap_and_its_edge():
    out = docmod.normalize(_doc([_edge_snap('e1', 'J1', EDGE), _edge_snap('e2', 'J2', {**EDGE, 'along': 0.001})]))
    assert out['connections'][0]['params']['edge'] == {**EDGE, 'angle': 270.0, 'along': 0.0}
    assert [s['child'] for s in docmod.placement_order(out)] == ['J1', 'J2']  # one edge holds any number of pins


def test_the_pin_held_on_an_edge_can_still_be_in_a_junction():
    out = docmod.normalize(_doc([_edge_snap('e1', 'J1', EDGE), _edge_snap('e2', 'J2', GAP),
                                 {'id': 'j', 'kind': 'junction', 'a': {'instance': 'J1', 'port': 'edge'}, 'b': {'instance': 'J2', 'port': 'edge'}, 'params': {}}]))
    assert {c['id']: c['kind'] for c in out['connections']} == {'e1': 'snap', 'e2': 'snap', 'j': 'junction'}


@pytest.mark.parametrize('conn, message', [
    ({**_edge_snap('e1', 'J1', EDGE), 'kind': 'route'}, 'only a snap'),
    ({**_edge_snap('e1', 'J1', EDGE), 'params': {}}, 'params.edge'),
    ({**_edge_snap('e1', 'J1', EDGE), 'params': 'fast'}, 'params must be an object'),
    ({**_edge_snap('e1', 'J1', EDGE), 'params': [1]}, 'params must be an object'),
    ({**_edge_snap('e1', 'J1', {**EDGE, 'level': -1})}, 'level'),
    ({**_edge_snap('e1', 'J1', {**EDGE, 'angle': 'x'})}, 'angle'),
    ({'id': 'e1', 'kind': 'snap', 'a': {'instance': 'J1', 'port': 'edge'}, 'b': {'instance': 'Q', 'port': 'edge:cross'}, 'params': {'edge': EDGE}}, 'first end'),
])
def test_a_bad_edge_snap_is_refused(conn, message):
    with pytest.raises(docmod.LayoutDocError, match=message):
        docmod.normalize(_doc([conn]))


# --- the build (Qiskit Metal) ---

def _built(params=None, extra=()):
    pytest.importorskip('qiskit_metal')
    from backend.services.layout import engine_metal
    doc = _doc([_edge_snap('e1', 'J1', EDGE), _edge_snap('e2', 'J2', GAP), *extra])
    doc['instances'][0]['params'] = params or {}
    res = engine_metal.build(doc)
    pins = {i: next(p for p in res['instances'][i]['ports'] if p['name'] == 'edge') for i in ('J1', 'J2')}
    return res, pins


def test_a_cutout_on_the_arms_end_goes_in_the_metal_and_one_on_the_gaps_edge_in_the_ground_facing_each_other():
    res, pins = _built()
    assert res['errors'] == {}
    assert (pins['J1']['x'], pins['J1']['y'], pins['J1']['angle']) == pytest.approx((0, -0.2, 270))  # out of the arm, into the gap
    assert (pins['J2']['x'], pins['J2']['y'], pins['J2']['angle']) == pytest.approx((0, -0.22, 90))  # out of the ground, into the gap
    st = {c['id']: c for c in res['connections']}
    assert st['e1']['ok'] and st['e1']['edge']['y'] == pytest.approx(-0.2)


def test_a_shorter_arm_takes_both_cutouts_with_it():
    _res, pins = _built({'cross_length': '150um'})
    assert (pins['J1']['y'], pins['J2']['y']) == pytest.approx((-0.15, -0.17))


def test_a_wider_gap_moves_the_ground_one_and_the_junction_spans_it():
    junction = {'id': 'j', 'kind': 'junction', 'a': {'instance': 'J1', 'port': 'edge'}, 'b': {'instance': 'J2', 'port': 'edge'},
                'params': {'junction_class': 'jj_manhattan', 'leads': 'none'}}
    res, pins = _built({'cross_gap': '40um'}, [junction])
    assert (pins['J1']['y'], pins['J2']['y']) == pytest.approx((-0.2, -0.24))
    st = {c['id']: c for c in res['connections']}
    assert st['j']['ok'] and st['j']['metal_gap_um'] == pytest.approx(40)


def test_an_edge_that_is_gone_is_the_connections_error_not_the_builds():
    pytest.importorskip('qiskit_metal')
    from backend.services.layout import engine_metal
    res = engine_metal.build(_doc([_edge_snap('e1', 'J1', {**EDGE, 'level': 40})]))
    st = {c['id']: c for c in res['connections']}
    assert not st['e1']['ok'] and 'gone' in st['e1']['error'] and 'J1' in res['errors']


def test_an_element_the_component_does_not_draw_is_named():
    pytest.importorskip('qiskit_metal')
    from backend.services.layout import engine_metal
    res = engine_metal.build(_doc([_edge_snap('e1', 'J1', {**EDGE, 'element': 'nope'})]))
    assert "no drawn polygon 'nope'" in res['errors']['J1']
