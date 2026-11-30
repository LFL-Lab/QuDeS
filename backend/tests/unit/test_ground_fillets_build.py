"""Ground fillets through a real Qiskit Metal build (in this process): a rectangular pocket crossed by a diagonal cut-out at
45 and at 30 degrees - acute tips of ground where they meet, as at a lead / pocket tip - and the pocket's own
square corners. Every corner the picker offers is rounded, and then the chip's ground - and the GDS written from the build -
must have no needle: no outline turning back under 10 degrees with an arm over 0.5 um, and no metal under 50 nm next to a
wedge."""
import math

import gdstk
import pytest

from backend.services import gds_export, ground_check
from backend.services.layout import document as docmod
from backend.services.layout import engine_metal as em
from backend.services.layout import manager
from backend.services.layout.opposite_cutouts import _to_shared


@pytest.fixture
def in_process(monkeypatch):
    """manager's tool calls run Qiskit Metal here instead of in its worker."""
    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_call', lambda tool, op, args: em.build(args['doc']) if op == 'build' else em.script(args['doc']))
    manager._FIRST_PASS.clear()
    manager._FIRST_PASS_CACHES.clear()


def _doc(angle, fillets=()):
    rect = lambda iid, x, y, w, h, rot=0: {'id': iid, 'component': 'Rectangle', 'x': x, 'y': y, 'rotation': rot, 'mirror': False,
                                           'chip': 'c1', 'params': {'width': f'{w}um', 'height': f'{h}um', 'subtract': True}}
    return docmod.normalize({
        'tool': 'metal', 'name': 'tips',
        'stack': [{'id': 'c1', 'size_x': 2, 'size_y': 2, 'thickness': 0.5},
                  {'id': 'c2', 'size_x': 2, 'size_y': 2, 'thickness': 0.5, 'flipped': True, 'gap': 0.012}],
        # the pocket, and a 30 um wide lead cut-out running into its top edge at `angle` (its lower end at (50, 50) um)
        'instances': [rect('P1', 0, 0, 200, 200), rect('L1', 0.05 - 0.1 * math.cos(math.radians(angle)), 0.05 + 0.1 * math.sin(math.radians(angle)), 30, 200, 90 - angle)],
        'connections': [], 'ground_fillets': list(fillets)})


def _needles(rings_mm, zone=None):
    """Outline vertices turning back under 10 degrees with an arm over 0.5 um: (x, y, deg) in um."""
    out = []
    for ring in rings_mm:
        pts = ring[:-1] if ring[0] == ring[-1] else ring
        for i in range(len(pts)):
            a, b, c = pts[i - 1], pts[i], pts[(i + 1) % len(pts)]
            u = ((a[0] - b[0]) * 1e3, (a[1] - b[1]) * 1e3)
            v = ((c[0] - b[0]) * 1e3, (c[1] - b[1]) * 1e3)
            lu, lv = math.hypot(*u), math.hypot(*v)
            if lu < 1e-9 or lv < 1e-9:
                continue
            ang = math.degrees(math.acos(max(-1.0, min(1.0, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)))))
            if ang < 10 and max(lu, lv) > 0.5:
                out.append((round(b[0] * 1e3, 2), round(b[1] * 1e3, 2), round(ang, 2)))
    return out


def _rounded_build(angle):
    doc = _doc(angle)
    manager.build(doc)
    corners = manager.ground_corners(doc, 'c1', 0.005)
    chip = doc['stack'][0]
    fillets = [{'id': f'GF{n}', 'chip': 'c1', 'radius': 0.005, 'at': list(_to_shared(chip, *c['at']))} for n, c in enumerate(corners)]
    rounded = _doc(angle, fillets)
    return corners, rounded, manager.build(rounded)


@pytest.mark.parametrize('angle', [45, 30])
def test_acute_tips_and_square_corners_round_without_a_needle(in_process, angle):
    corners, doc, result = _rounded_build(angle)
    kinds = sorted(c['kind'] for c in corners)
    assert kinds.count('cut') >= 1 and kinds.count('fill') >= 3  # the acute ground tip(s) cut back, the pocket's corners filled
    report = result['ground_fillets']['c1']
    assert len(report['corners']) == len(corners)  # every one picked was rounded
    design = result['design']
    rings = [ring for g in design['ground'] if g.get('chip') == 'c1' for poly in g['polygons'] for ring in poly]
    assert _needles(rings) == []
    # no metal thinner than 50 nm next to a wedge
    view = {**design, 'shapes': [s for s in design['shapes'] if s.get('chip') == 'c1'], 'ground': [g for g in design['ground'] if g.get('chip') == 'c1']}
    metal, zone, _ = ground_check.metal_of(view)
    assert ground_check.narrow(metal, 0.05, zone) == []


@pytest.mark.parametrize('angle', [45, 30])
def test_the_gds_of_such_a_build_has_the_same_clean_outline(in_process, angle, tmp_path):
    _, _, result = _rounded_build(angle)
    design = result['design']
    view = {**design, 'chips': [c for c in design['chips'] if c.get('name') == 'c1'] or design['chips'][:1],
            'shapes': [s for s in design['shapes'] if s.get('chip') == 'c1'], 'ground': [g for g in design['ground'] if g.get('chip') == 'c1']}
    gds_export.write_gds(view, {}, tmp_path / 'c1.gds')
    polys = [p for p in gdstk.read_gds(str(tmp_path / 'c1.gds')).top_level()[0].polygons if p.layer == 1]
    assert polys
    assert _needles([[(x / 1e3, y / 1e3) for x, y in p.points] for p in polys]) == []


def test_check_ground_tells_an_outline_needle_left_in_a_build():
    # a ground ring running out 12 um along a diagonal and straight back: G6
    ring = [[0, 0], [0.2, 0], [0.2, 0.2], [0.2085, 0.2085], [0.2, 0.2], [0, 0.2], [0, 0]]
    design = {'units': 'mm', 'shapes': [], 'components': [], 'ground': [{'layer': 1, 'polygons': [[ring]]}]}
    out = ground_check.check_design(design)
    g6 = [m for m in out['markers'] if m['rule'] == 'G6']
    assert len(g6) == 1 and 'needle' in g6[0]['message']
    clean = {**design, 'ground': [{'layer': 1, 'polygons': [[[[0, 0], [0.2, 0], [0.2, 0.2], [0, 0.2], [0, 0]]]]}]}
    assert [r['count'] for r in ground_check.check_design(clean)['rules'] if r['id'] == 'G6'] == [0]


def _single(fillets=()):
    """The same pocket and 45 degree lead on a single chip (no stack): its ground fillets carry no chip."""
    doc = _doc(45)
    instances = [{k: v for k, v in i.items() if k != 'chip'} for i in doc['instances']]
    return docmod.normalize({'tool': 'metal', 'name': 'tips', 'chip': {'size_x': 2, 'size_y': 2}, 'instances': instances,
                             'connections': [], 'ground_fillets': list(fillets)})


def test_a_single_chip_gets_its_corners_picked_and_rounded_too(in_process):
    doc = _single()
    manager.build(doc)
    corners = manager.ground_corners(doc, None, 0.005)
    assert len(corners) >= 4
    fillets = [{'id': f'GF{n}', 'radius': 0.005, 'at': c['at']} for n, c in enumerate(corners)]  # its own frame: no chip
    rounded = _single(fillets)
    assert len(rounded['ground_fillets']) == len(corners) and all('chip' not in f for f in rounded['ground_fillets'])
    result = manager.build(rounded)
    assert len(result['ground_fillets'][manager.SINGLE_CHIP]['corners']) == len(corners)
    metal, zone, _ = ground_check.metal_of(result['design'])
    assert ground_check.narrow(metal, 0.05, zone) == []
    assert manager.ground_corners(rounded, None, 0.005) == []  # all rounded now
    # the script Simulate loads has the wedges too
    assert manager.script(rounded) != manager.script(doc)
