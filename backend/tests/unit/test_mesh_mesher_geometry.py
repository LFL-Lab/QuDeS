"""The initial mesh's geometry steps (services/mesh/mesher.py) that run before Meshwell: reading the GDS into conductor
bodies, making polygons Meshwell can fragment, the domain, the fine-mesh rules and cleaning the written mesh file. No
Meshwell needed (gdstk and shapely are in the main environment too); the real meshing is in test_mesh_mesher_run.py.

Rules:
- read_bodies reads the spec's top cell (or the GDS's top-level cell when the name is not there), merges each spec layer
  (datatype 0) and names every merged body by its bounding box against the spec's nets: a signal's name or 'ground'.
  A body the spec does not know, or a signal net with no body, stops the mesh with MeshRunError - the GDS was changed
  after the spec was made. A GDS keyhole (a hole joined to the outline by a zero-width cut) comes back as a polygon
  with a real hole
- without_holes cuts a polygon with holes into simply connected parts (a ring becomes two C shapes) that together are
  exactly the polygon: Meshwell does not fragment a surface with a hole with the rest of the model
- metal_edges is None when every metal edge lies on the chip outline (nothing inside the chip faces a gap)
- the domain: the substrate footprint is the chip box; the vacuum box is it plus the margins, from its z range's bottom
  - the vacuum below to its top + the vacuum above (the Ansys box; test_mesh_domain.py compares the two)
- the fine-mesh rules count only with a known kind (band, region, gap) and a length
- drop_groups leaves a mesh file alone when it has no physical names / elements or nothing to drop, and keeps the
  elements without a physical tag
- the mesher's output lines start with '[qudes-mesh] '; a stage line is '[qudes-mesh] stage: <name>' (the progress bar)
"""
import gdstk
import pytest
from shapely.geometry import Polygon, box

from backend.services.mesh import mesher


# ---------------------------------------------------------------- log lines

def test_log_and_stage_lines_carry_the_mesher_prefix(capsys):
    mesher.log('hello')
    mesher.stage('reading the GDS')
    assert capsys.readouterr().out == '[qudes-mesh] hello\n[qudes-mesh] stage: reading the GDS\n'


# ---------------------------------------------------------------- reading the GDS

def _gds(path, cell_name='TOP'):
    """A 100 um ground square with a 40 um hole (gdstk writes it as a keyhole), a 10 um pad in the hole; layer 2 has a
    strip that no spec below imports."""
    lib = gdstk.Library()
    cell = lib.new_cell(cell_name)
    for p in gdstk.boolean(gdstk.rectangle((0, 0), (100, 100)), gdstk.rectangle((30, 30), (70, 70)), 'not', layer=1):
        cell.add(p)
    cell.add(gdstk.rectangle((45, 45), (55, 55), layer=1))
    cell.add(gdstk.rectangle((0, 200), (10, 210), layer=2))
    lib.write_gds(str(path))
    return path


def _spec(signals=None, ground=None, top='TOP'):
    return {'top_cell': top, 'layers': [{'layer': 1}],
            'nets': {'signals': signals if signals is not None else [{'name': 'pad', 'layer': 1,
                                                                      'bbox_um': [45, 45, 55, 55]}],
                     'ground': ground if ground is not None else [{'layer': 1, 'bbox_um': [0, 0, 100, 100]}]}}


def test_the_bodies_are_named_by_their_bounding_box(tmp_path):
    bodies = mesher.read_bodies(_spec(), _gds(tmp_path / 'd.gds'))
    assert sorted(bodies) == ['ground', 'pad']
    (layer, pad), = bodies['pad']
    assert layer == 1 and pad.area == pytest.approx(100.0)
    (layer, ground), = bodies['ground']
    assert layer == 1 and ground.is_valid and len(ground.interiors) == 1  # the keyhole is a real hole now
    assert ground.area == pytest.approx(100 * 100 - 40 * 40)


def test_an_unknown_top_cell_name_falls_back_to_the_top_level_cell(tmp_path):
    bodies = mesher.read_bodies(_spec(top='RENAMED'), _gds(tmp_path / 'd.gds'))
    assert sorted(bodies) == ['ground', 'pad']


def test_a_body_the_spec_does_not_know_stops_the_mesh(tmp_path):
    with pytest.raises(mesher.MeshRunError, match=r'GDS layer 1: a metal body at \(45\.0, 45\.0, 55\.0, 55\.0\) is not '
                                                  r'in the spec \(was the GDS changed'):
        mesher.read_bodies(_spec(signals=[]), _gds(tmp_path / 'd.gds'))


def test_a_signal_net_missing_from_the_gds_stops_the_mesh(tmp_path):
    signals = [{'name': 'pad', 'layer': 1, 'bbox_um': [45, 45, 55, 55]},
               {'name': 'Q9', 'layer': 1, 'bbox_um': [500, 500, 510, 510]},
               {'name': 'bus', 'layer': 1, 'bbox_um': [600, 500, 610, 510]}]
    with pytest.raises(mesher.MeshRunError, match='conductor\\(s\\) missing from the GDS: Q9, bus'):
        mesher.read_bodies(_spec(signals=signals), _gds(tmp_path / 'd.gds'))


# ---------------------------------------------------------------- polygons Meshwell can fragment

def test_a_polygon_without_holes_stays_whole():
    square = box(0, 0, 10, 10)
    assert mesher.without_holes(square) == [square]


def test_empty_or_non_polygon_shapes_give_nothing():
    assert mesher.without_holes(Polygon()) == []
    assert mesher.without_holes(box(0, 0, 1, 1).union(box(5, 5, 6, 6))) == []  # a MultiPolygon


def test_a_ring_becomes_two_c_shapes_that_cover_it_exactly():
    ring = box(0, 0, 10, 10).difference(box(3, 3, 7, 7))
    parts = mesher.without_holes(ring)
    assert len(parts) == 2 and all(not p.interiors for p in parts)
    assert sum(p.area for p in parts) == pytest.approx(ring.area)
    from shapely.ops import unary_union
    assert unary_union(parts).symmetric_difference(ring).area == pytest.approx(0.0, abs=1e-9)


def test_every_hole_is_cut_until_no_part_has_one():
    plate = box(0, 0, 30, 10).difference(box(2, 2, 8, 8)).difference(box(20, 2, 28, 8))
    parts = mesher.without_holes(plate)
    assert len(parts) >= 3 and all(not p.interiors for p in parts)
    assert sum(p.area for p in parts) == pytest.approx(plate.area)


# ---------------------------------------------------------------- edges, domain, rules

def test_metal_lying_only_on_the_chip_outline_has_no_edges_inside():
    foot = box(0, 0, 100, 100)
    assert mesher.metal_edges([box(0, 0, 100, 100)], foot) is None


def test_the_box_is_the_chip_box_plus_the_margins_and_the_vacuum_above_and_below():
    spec = {'domain': {'metal_bounds_um': [20, 10, 80, 40], 'chip_bounds_um': [0, 0, 100, 50], 'z_range_um': [-300, 0],
                       'margin_um': [10, 5], 'vacuum_above_um': 1000, 'vacuum_below_um': 2000},
            'substrate': {'thickness_um': 300}}
    d = mesher.domain(spec)
    assert d['footprint'] == [0, 0, 100, 50]  # the chip box, not the metal's
    assert d['box'] == [-10, -5, 110, 55]
    assert d['z_top'] == 1000 and d['z_bottom'] == -300 - 2000 and d['substrate_thickness_um'] == 300
    assert mesher.vacuum_box(spec) == [-10, -5, -2300, 110, 55, 1000]
    assert mesher.box_text(d['box'], d['z_bottom'], d['z_top']) == 'vacuum box 120 x 60 x 3300 um (x -10 .. 110, y -5 .. 55, z -2300 .. 1000 um)'


def test_a_rule_polygon_keeps_its_holes():
    rule = {'polygon': {'exterior': [[0, 0], [10, 0], [10, 10], [0, 10]], 'holes': [[[4, 4], [6, 4], [6, 6], [4, 6]]]}}
    poly = mesher.rule_polygon(rule)
    assert poly.area == pytest.approx(96.0) and len(poly.interiors) == 1


def test_only_known_rule_kinds_with_a_length_refine():
    rules = [{'kind': 'band', 'mesh_um': 5}, {'kind': 'region', 'mesh_um': 2}, {'kind': 'gap', 'mesh_um': 1},
             {'kind': 'port', 'mesh_um': 1}, {'kind': 'band', 'mesh_um': 0}, {'kind': 'gap'}]
    out = mesher.mesh_refinements({'mesh': {'rules': rules}})
    assert out == {'band': [rules[0]], 'region': [rules[1]], 'gap': [rules[2]]}
    assert mesher.mesh_refinements({}) == {'band': [], 'region': [], 'gap': []}


# ---------------------------------------------------------------- cleaning the mesh file

MSH = ['$MeshFormat', '2.2 0 8', '$EndMeshFormat',
       '$PhysicalNames', '2', '2 1 "conductor_ground"', '3 2 "substrate"', '$EndPhysicalNames',
       '$Nodes', '4', '1 0 0 0', '2 1 0 0', '3 0 1 0', '4 0 0 1', '$EndNodes',
       '$Elements', '2', '1 2 2 1 5 1 2 3', '2 4 2 2 1 1 2 3 4', '$EndElements', '']


def test_a_mesh_file_with_nothing_to_drop_is_left_byte_for_byte(tmp_path):
    msh = tmp_path / 'mesh.msh'
    msh.write_text('\n'.join(MSH))
    before = msh.read_bytes()
    mesher.drop_groups(msh, mesher.extra_group)
    assert msh.read_bytes() == before


def test_a_mesh_file_without_physical_names_is_left_alone(tmp_path):
    msh = tmp_path / 'mesh.msh'
    text = '$MeshFormat\n2.2 0 8\n$EndMeshFormat\n$Nodes\n0\n$EndNodes\n'
    msh.write_text(text)
    mesher.drop_groups(msh, lambda name: True)
    assert msh.read_text() == text


def test_elements_without_a_physical_tag_stay_when_groups_are_dropped(tmp_path):
    msh = tmp_path / 'mesh.msh'
    lines = MSH[:MSH.index('$Elements')] + ['$Elements', '3', '1 2 2 1 5 1 2 3', '2 15 0 4', '3 4 2 2 1 1 2 3 4',
                                             '$EndElements', '']
    msh.write_text('\n'.join(lines))
    mesher.drop_groups(msh, lambda name: name == 'conductor_ground')
    out = msh.read_text().splitlines()
    names = out[out.index('$PhysicalNames') + 1:out.index('$EndPhysicalNames')]
    assert names == ['1', '3 2 "substrate"']
    assert out[out.index('$Elements') + 1:out.index('$EndElements')] == ['2', '1 15 0 4', '2 4 2 2 1 1 2 3 4']
