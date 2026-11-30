"""The indium bump rules of a chip stack (services/layout/stack.py, as frontend/src/utils/bumpRules.js).

A round bump is a regular polygon of 64 vertices wherever it becomes geometry (the mesh's footprint, the Ansys post); every
bump has the size and shape it is given (there is no built-in one; these tests use 15 um bumps on 30 um UBM squares). The rules are the design's foundry's (services/foundry.py): here a made-up profile, "example", with
no part of a bump in the 250 um square in a corner of any chip of the stack and at least 25 um between two bumps on the
same chip, edge to edge. A design that breaks them is reported (the build's notes), never changed or refused. With no
foundry there are no rules.
"""
import json
import math
import os
from pathlib import Path

import pytest

from backend.services.layout import document as docmod
from backend.services.layout import stack
from backend.services.mesh import spec as mesh_spec
from backend.tests.unit.stack_sizes import CLEARANCE, GAP, HARDSTOP, THICKNESS


EXAMPLE = {'label': 'Example', 'chip': {'size_x': 2, 'size_y': 2}, 'bump_rules': {'min_gap_um': 25, 'corner_zone_um': 250}}


@pytest.fixture(autouse=True)
def _example_foundry():
    folder = Path(os.environ['QUDES_FOUNDRIES'])
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / 'example.json'
    path.write_text(json.dumps(EXAMPLE), encoding='utf-8')
    yield
    path.unlink(missing_ok=True)


def _doc(fixtures, foundry='example'):
    return docmod.normalize({
        'tool': 'gdsfactory', 'name': 'flip', 'foundry': foundry, 'bump_pads': {'middle': 0.03}, 'hardstop_clearance': CLEARANCE,
        'stack': [{'id': 'qubit', 'size_x': 2, 'size_y': 2, 'thickness': THICKNESS},
                  {'id': 'cap', 'size_x': 1.6, 'size_y': 1.6, 'thickness': THICKNESS, 'flipped': True, 'gap': GAP}],
        'instances': [], 'connections': [], 'fixtures': fixtures,
    })


def _bump(fid, x, y, size=0.015, **kw):
    return {'id': fid, 'kind': 'bump', 'shape': 'round', 'x': x, 'y': y, 'size': size, **kw}


def test_the_numbers_are_in_one_place_and_the_rules_are_the_foundrys():
    assert stack.BUMP_VERTICES == 64
    # no built-in bump size, UBM square or hardstop clearance: the design's (or the IndiumBump / HardStop shapes')
    assert not any(hasattr(stack, k) for k in ('BUMP_DIAMETER', 'FIXTURE_SIZE', 'BUMP_PADS', 'HARDSTOP_CLEARANCE', 'DEFAULT_GAP', 'DEFAULT_THICKNESS'))
    assert stack.bump_rules(_doc([])) == pytest.approx({'min_gap': 0.025, 'corner_zone': 0.25})
    assert stack.bump_rules(_doc([], foundry='none')) == {'min_gap': 0.0, 'corner_zone': 0.0}
    assert stack.bump_rules(_doc([], foundry='other')) == {'min_gap': 0.0, 'corner_zone': 0.0}  # no profile of that id
    assert not stack.bump_problems(_doc([_bump('B1', -0.99, -0.99), _bump('B2', -0.97, -0.99)], foundry='none'))
    assert mesh_spec.BUMP_SIDES == stack.BUMP_VERTICES  # the mesh spec's copy


def test_a_gap_rule_of_zero_is_not_checked_even_for_overlapping_bumps():
    overlapping = [_bump('B1', 0, 0), _bump('B2', 0.005, 0)]
    assert not stack.bump_problems(_doc(overlapping, foundry='none'))
    assert stack.bump_problems(_doc(overlapping))  # the example foundry has a gap rule


def test_a_round_bump_is_a_64_gon_on_its_circle():
    pts = stack.bump_polygon(1.0, 2.0, 0.015)
    assert len(pts) == 64 == len(set(pts))
    assert all(math.hypot(x - 1.0, y - 2.0) == pytest.approx(0.0075) for x, y in pts)
    poly = mesh_spec.bump_polygon({'center_um': [10, 20], 'size_um': 15, 'shape': 'round'})
    assert len(poly.exterior.coords) - 1 == 64
    assert mesh_spec.bump_polygon({'center_um': [0, 0], 'size_um': 15, 'shape': 'square'}).area == pytest.approx(225)


def test_every_bump_keeps_the_size_it_is_given_and_one_without_is_refused():
    a, b = _doc([_bump('B1', 0, 0), _bump('B2', 0.3, 0, size=0.045)])['fixtures']
    assert (a['size'], b['size']) == (0.015, 0.045)
    with pytest.raises(docmod.LayoutDocError, match='Bump B1 has no size'):
        _doc([{'id': 'B1', 'kind': 'bump', 'shape': 'round', 'x': 0, 'y': 0}])


def test_the_corner_zones_are_those_of_every_chip():
    zones = stack.corner_zones(_doc([])['stack'], 0.25)
    assert len(zones) == 8
    assert {'chip': 'qubit', 'rect': (-1, -1, -0.75, -0.75)} in zones
    assert any(z['chip'] == 'cap' and z['rect'] == pytest.approx((0.55, 0.55, 0.8, 0.8)) for z in zones)
    assert stack.corner_zones(_doc([])['stack'], 0) == []


@pytest.mark.parametrize('x, y, bad', [
    (0, 0, False),
    (-0.9, -0.9, True),                       # in the bottom chip's corner
    (0.7, 0.7, True),                         # in the smaller top chip's corner, well inside the bottom chip
    (-0.75 + 0.015, -0.9, False),             # its 30 um UBM square just touching the zone's edge: allowed
    (-0.75 + 0.0149, -0.9, True),             # a hair over it
    (-0.75 + 0.0076, -0.9, True),             # the circle clear, its UBM square not: the whole structure counts
    (0.55 - 0.0149, 0.55 - 0.0149, True),     # diagonally: the square's corner in the zone's corner
    (0.55 - 0.015, 0.55 - 0.015, False),      # corner to corner: touching
])
def test_no_part_of_a_bump_in_a_corner_zone(x, y, bad):
    problems = stack.bump_problems(_doc([_bump('B1', x, y)]))
    assert bool(problems) is bad
    if bad:
        assert 'corner zone' in problems[0]['problems'][0]


def test_a_square_bump_touching_a_rectangle_is_at_distance_zero_and_overlapping_it_is_negative():
    rect = (0.0, 0.0, 1.0, 1.0)
    square = {'size': 0.03, 'shape': 'square', 'y': 0.5}
    assert stack._to_rect({**square, 'x': -0.015}, rect) == pytest.approx(0.0)  # its edge exactly on the rectangle's edge
    assert stack._to_rect({**square, 'x': -0.01}, rect) == pytest.approx(-0.005)  # 5 um inside
    assert stack._to_rect({**square, 'x': -0.025}, rect) == pytest.approx(0.01)  # 10 um clear
    assert stack._to_rect({'size': 0.03, 'shape': 'square', 'x': -0.015, 'y': -0.015}, rect) == pytest.approx(0.0)  # corner to corner
    assert stack._to_rect({'size': 0.03, 'shape': 'square', 'x': -0.02, 'y': -0.02}, rect) == pytest.approx(math.hypot(0.005, 0.005))
    # a touch is not an overlap for the corner zones
    assert stack._to_rect({**square, 'x': -0.015}, rect) >= -stack._EPS


def test_bumps_keep_25_um_apart_edge_to_edge():
    ok = 0.015 + 0.025  # center to center for two 15 um bumps
    assert not stack.bump_problems(_doc([_bump('B1', 0, 0), _bump('B2', ok, 0)]))
    bad = stack.bump_problems(_doc([_bump('B1', 0, 0), _bump('B2', ok - 0.001, 0)]))
    assert [b['id'] for b in bad] == ['B1', 'B2'] and 'less than 25 um from B2' in bad[0]['problems'][0]
    # different diameters: (15 + 45) / 2 + 25 = 55 um center to center
    assert not stack.bump_problems(_doc([_bump('B1', 0, 0), _bump('B2', 0, 0.055, size=0.045)]))
    assert stack.bump_problems(_doc([_bump('B1', 0, 0), _bump('B2', 0, 0.054, size=0.045)]))
    # a square one: its edge counts
    assert not stack.bump_problems(_doc([_bump('B1', 0, 0, shape='square'), _bump('B2', 0.04, 0.01, shape='square')]))
    assert stack.bump_problems(_doc([_bump('B1', 0, 0, shape='square'), _bump('B2', 0.0395, 0.01, shape='square')]))
    # hardstops are not bumps
    assert not stack.bump_problems(_doc([_bump('B1', 0, 0), {'id': 'H1', 'kind': 'hardstop', 'shape': 'square', 'x': 0.02, 'y': 0, 'size': HARDSTOP}]))


def test_bump_gap_between_shapes():
    r = {'x': 0, 'y': 0, 'size': 0.024}
    assert stack.bump_gap(r, {'x': 0.05, 'y': 0, 'size': 0.024}) == pytest.approx(0.026)
    assert stack.bump_gap(r, {'x': 0.05, 'y': 0, 'size': 0.024, 'shape': 'square'}) == pytest.approx(0.026)
    assert stack.bump_gap(r, {'x': 0.05, 'y': 0.05, 'size': 0.024, 'shape': 'square'}) == pytest.approx(math.hypot(0.038, 0.038) - 0.012)
    assert stack.bump_gap(r, {'x': 0.005, 'y': 0, 'size': 0.024}) < 0


def test_a_design_breaking_the_rules_is_reported_not_changed():
    fixtures = [_bump('B1', -0.9, 0.9, size=0.03), _bump('B2', 0, 0), _bump('B3', 0.02, 0)]
    doc = _doc(fixtures)
    assert [(f['x'], f['y'], f['size']) for f in doc['fixtures']] == [(-0.9, 0.9, 0.03), (0, 0, 0.015), (0.02, 0, 0.015)]
    assert [b['id'] for b in stack.bump_problems(doc)] == ['B1', 'B2', 'B3']
    note = stack.bump_note(doc)
    assert note.startswith('3 bump(s) break the bump rules: B1 in a 250 um corner zone of Level 1') and 'B2 less than 25 um from B3' in note
    part = {'ok': True, 'design': {'shapes': [], 'ground': [], 'components': [], 'chips': [{}]}}
    merged = stack.merge(doc, {'qubit': part, 'cap': part})
    assert merged['notes'] == [note]
    assert [f['x'] for f in merged['design']['fixtures']] == [-0.9, 0, 0.02]
    assert stack.bump_note(_doc([_bump('B1', 0, 0)])) is None
    assert stack.merge(_doc([_bump('B1', 0, 0)]), {'qubit': part, 'cap': part})['notes'] == []


# ------------------------------------------------------------------ the two shapes of a bump, merged underbumps
def test_a_bump_is_its_circle_on_its_ubm_square_each_on_its_layer():
    assert stack.pads_of(_doc([])) == {'middle': 0.03, 'outer': 0.03}  # the design's UBM square
    assert stack.BUMP_LAYERS == {'bump': 71, 'underbump': 72}  # no outer square
    every = stack.bump_shapes(_doc([_bump('B1', 0.1, 0.2)]))
    shapes = [s for s in every if s['chip'] == 'qubit']
    by = {s['element']: s for s in shapes}
    assert set(by) == {'bump', 'underbump'} and len(shapes) == 2
    assert [by[e]['layer'] for e in ('bump', 'underbump')] == [71, 72]
    assert all(s['component'] == s['fixture'] == 'B1' and not s['helper'] for s in every)
    # the flip chip above, where the bump lands: the same UBM square on its metal (in its own, mirrored frame)
    (cap,) = [s for s in every if s['chip'] == 'cap']
    assert (cap['id'], cap['element'], cap['layer']) == ('B1:underbump:cap', 'underbump', 72)
    assert cap['polygons'][0][0] == [[-0.115, 0.185], [-0.085, 0.185], [-0.085, 0.215], [-0.115, 0.215]]
    ring = by['bump']['polygons'][0][0]
    assert len(ring) == 64 and all(math.hypot(x - 0.1, y - 0.2) == pytest.approx(0.0075) for x, y in ring)
    assert by['underbump']['polygons'][0][0] == [[0.085, 0.185], [0.115, 0.185], [0.115, 0.215], [0.085, 0.215]]


def test_the_square_sizes_are_the_designs_and_the_shapes_are_in_the_frame_of_the_chip_they_stand_on():
    doc = docmod.normalize({
        'tool': 'gdsfactory', 'name': 'f', 'instances': [], 'connections': [], 'bump_pads': {'middle': 0.035},
        'stack': [{'id': 'a', 'size_x': 2, 'size_y': 2, 'thickness': THICKNESS, 'flipped': True, 'dx': 0.3},
                  {'id': 'b', 'size_x': 2, 'size_y': 2, 'thickness': THICKNESS, 'gap': GAP}],
        'fixtures': [_bump('B1', 0.1, 0.2, chip='a')],
    })
    assert doc['bump_pads'] == {'middle': 0.035}
    assert stack.pads_of(doc) == {'middle': 0.035, 'outer': 0.035}  # the corner zones are measured on the UBM square
    with_outer = docmod.normalize({**doc, 'bump_pads': {'middle': 0.035, 'outer': 0.05}})
    assert with_outer['bump_pads'] == {'middle': 0.035}  # an `outer` key is dropped
    by = {s['element']: s for s in stack.bump_shapes(doc)}
    assert by['underbump']['polygons'][0][0][0] == [pytest.approx(0.2 - 0.0175), pytest.approx(0.2 - 0.0175)]  # x_chip = dx - x
    with pytest.raises(docmod.LayoutDocError, match='positive'):
        docmod.normalize({**doc, 'bump_pads': {'middle': 0}})
    assert 'bump_pads' not in docmod.normalize({**_doc([]), 'bump_pads': None})  # a design without bumps needs none
    with pytest.raises(docmod.LayoutDocError, match='The bumps have no UBM square: set its side in the Chip stack panel'):
        docmod.normalize({**doc, 'bump_pads': None})  # with bumps it does: there is no built-in one


def test_merged_underbumps_are_one_rectangle_per_layer_each_bump_keeping_its_circle():
    fixtures = [_bump('B1', 0, 0), _bump('B2', 0.05, 0), _bump('B3', 0.05, 0.1), _bump('B4', 0.4, 0)]
    doc = docmod.normalize({**_doc(fixtures), 'bump_groups': [{'id': 'G1', 'members': ['B1', 'B2', 'B3', 'ghost']}]})
    assert doc['bump_groups'] == [{'id': 'G1', 'members': ['B1', 'B2', 'B3']}]  # a member that is gone is dropped
    shapes = stack.bump_shapes(doc)
    assert sorted(s['id'] for s in shapes) == sorted(['G1:underbump', 'B4:underbump', 'G1:underbump:cap', 'B4:underbump:cap',
                                                      'B1:bump', 'B2:bump', 'B3:bump', 'B4:bump'])
    g = {s['element']: s['polygons'][0][0] for s in shapes if s['component'] == 'G1' and s['chip'] == 'qubit'}
    assert g['underbump'] == [[-0.015, -0.015], [0.065, -0.015], [0.065, 0.115], [-0.015, 0.115]]
    # a group of one is no group; bumps on another chip than the first member's are left out of it
    assert stack.tidy_groups([{'id': 'G1', 'members': ['B1', 'ghost']}], fixtures) == []
    assert stack.tidy_groups([{'id': 'G1', 'members': ['B1', 'B2', 'X']}], [*fixtures, _bump('X', 1, 1, chip='c')]) == [{'id': 'G1', 'members': ['B1', 'B2']}]


def test_the_corner_zones_apply_to_a_merged_rectangle():
    # B2 alone is well clear of the corner, but merged with B1 the rectangle reaches into it
    fixtures = [_bump('B1', -0.5, -0.75), _bump('B2', -0.5, -0.5)]
    assert not stack.bump_problems(_doc(fixtures))
    grouped = docmod.normalize({**_doc(fixtures), 'bump_groups': [{'id': 'G1', 'members': ['B1', 'B2']}]})
    assert not stack.bump_problems(grouped)
    far = [_bump('B1', -0.82, -0.5), _bump('B2', -0.5, -0.9)]  # each clear alone; their rectangle covers the corner
    assert not stack.bump_problems(_doc(far))
    bad = stack.bump_problems(docmod.normalize({**_doc(far), 'bump_groups': [{'id': 'G1', 'members': ['B1', 'B2']}]}))
    assert [b['id'] for b in bad] == ['B1', 'B2'] and 'corner zone of Level 1' in bad[0]['problems'][0]


def test_a_merged_groups_margins_grow_its_rectangles_on_every_side_and_count_for_the_corner_zones():
    fixtures = [_bump('B1', -0.5, -0.75), _bump('B2', -0.5, -0.5)]
    doc = docmod.normalize({**_doc(fixtures), 'bump_groups': [{'id': 'G1', 'members': ['B1', 'B2'], 'margin_x': 0.01, 'margin_y': 0}]})
    assert doc['bump_groups'] == [{'id': 'G1', 'members': ['B1', 'B2'], 'margin_x': 0.01}]  # 0 is the default: not kept
    (u,) = stack.underbump_rects(doc)
    assert u['outer'] == u['middle'] == pytest.approx((-0.525, -0.765, -0.475, -0.485))
    assert not stack.bump_problems(doc)
    wide = docmod.normalize({**doc, 'bump_groups': [{'id': 'G1', 'members': ['B1', 'B2'], 'margin_x': 0.3, 'margin_y': 0.05}]})
    assert [b['id'] for b in stack.bump_problems(wide)] == ['B1', 'B2']  # x -0.82, y -0.82: into the corner
    with pytest.raises(docmod.LayoutDocError, match='margin_x cannot be negative'):
        docmod.normalize({**doc, 'bump_groups': [{'id': 'G1', 'members': ['B1', 'B2'], 'margin_x': -0.01}]})


def test_the_gap_is_between_the_circles_the_squares_may_overlap():
    doc = docmod.normalize({**_doc([_bump('B1', 0, 0), _bump('B2', 0.04, 0)]), 'bump_pads': {'middle': 0.05}})
    assert not stack.bump_problems(doc)  # 50 um UBM squares overlap by 10 um


def test_a_build_of_the_stack_has_the_bump_shapes_and_the_underbumps():
    doc = docmod.normalize({**_doc([_bump('B1', 0, 0), _bump('B2', 0.05, 0)]), 'bump_groups': [{'id': 'G1', 'members': ['B1', 'B2']}]})
    part = {'ok': True, 'design': {'shapes': [{'id': 0, 'component': 'Q', 'element': 'a', 'layer': 1, 'polygons': []}], 'ground': [],
                                   'components': [], 'chips': [{}], 'layers': [1]}}
    design = stack.merge(doc, {'qubit': part, 'cap': part})['design']
    assert [s['id'] for s in design['shapes'] if s.get('fixture')] == ['G1:underbump', 'G1:underbump:cap', 'B1:bump', 'B2:bump']
    assert design['layers'] == [1, 71, 72]
    u, top = design['underbumps']  # on the face of the chip the bumps stand on, and of the flip chip they land on
    assert u['owner'] == 'G1' and u['members'] == ['B1', 'B2'] and u['chip'] == 'qubit' and u['z'] == 0.0 and u['dir'] == 1
    assert top['owner'] == 'G1' and top['chip'] == 'cap' and top['z'] == pytest.approx(GAP) and top['dir'] == -1
    assert top['middle'] == u['middle']  # the shared frame
    assert u['outer'] == u['middle'] == pytest.approx((-0.015, -0.015, 0.065, 0.015))


def test_a_hardstop_stands_on_the_substrate_the_metal_of_the_chip_below_cleared_around_it():
    """A hardstop rests on the lower chip's substrate: a square of its metal, the design's clearance on a side, is cut away
    around it (as a flux hole of that chip, in its frame). The flip chip above keeps its metal - the hardstop touches it."""
    doc = docmod.normalize({**_doc([_bump('B1', 0, 0), {'id': 'H1', 'kind': 'hardstop', 'shape': 'square', 'x': 0.5, 'y': 0.3,
                                                         'size': HARDSTOP, 'chip': 'qubit'}])})
    assert doc['hardstop_clearance'] == CLEARANCE
    (clear,) = stack.hardstop_clearances(doc, 'qubit')
    assert clear == {'id': 'H1_clearance', 'chip': 'qubit', 'x': 0.5, 'y': 0.3, 'size': CLEARANCE, 'shape': 'square', 'hardstop': 'H1'}
    assert stack.sub_doc(doc, 'qubit')['flux_holes'] == [clear]
    assert stack.hardstop_clearances(doc, 'cap') == [] and 'flux_holes' not in stack.sub_doc(doc, 'cap')
    assert 'flux_holes' not in doc or not any(h.get('hardstop') for h in doc['flux_holes'])  # the design's own holes: untouched
    # without a clearance (none in the design, no HardStop shape) the hardstop is refused, said what to set
    no_clearance = {k: v for k, v in doc.items() if k != 'hardstop_clearance'}
    with pytest.raises(docmod.LayoutDocError, match='The hardstops have no clearance'):
        docmod.normalize(no_clearance)
    with pytest.raises(ValueError, match='The hardstops have no clearance'):
        stack.hardstop_clearances(no_clearance, 'qubit')


def test_a_square_bump_that_touches_a_rectangle_side_is_at_distance_zero():
    """The square's gap to a rectangle is the larger of its x and y gaps: touching on one side is 0, not an overlap."""
    square = {'x': 0.0, 'y': 0.0, 'size': 2.0, 'shape': 'square'}
    assert stack._to_rect(square, (1.0, -1.0, 3.0, 1.0)) == 0.0
    assert stack._to_rect(square, (0.5, -1.0, 3.0, 1.0)) == -0.5
    assert stack._to_rect(square, (2.0, -1.0, 3.0, 1.0)) == 1.0
