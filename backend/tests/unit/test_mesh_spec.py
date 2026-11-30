"""The initial mesh's spec and sizes (services/mesh/spec.py, mesher.py) - no Meshwell needed here.

Rules:
- the spec is the geometry (layers, substrate, domain, conductor bodies) and the Mesh page's settings; it does not
  depend on any Palace setting, and a design whose metal is all ground is fine (no solver terminals here)
- the mesh settings come from the 'mesh' settings tab; missing fields take their defaults (4 elements across a gap or
  trace, growth 0.3, 10 GHz, 3 per wavelength, the fine-mesh rules off); a blank wavelength field turns the wavelength
  limit off
- the wavelength limit: an element is at most lambda / n - the free-space wavelength in the vacuum, lambda / sqrt(eps_r)
  in the substrate; no frequency or no count means no limit; it caps the far-field and substrate sizes (and the floor
  never exceeds them)
- the sizing is automatic: each metal edge facing a gap is sized by its local width - the gap it faces or the trace it
  bounds, the narrower, measured along a fan of rays so a conductor's corner beside it counts - divided by the elements
  across it, between the floor and the far size; away from the edges the size grows linearly by `growth` per um
- the signature changes with the geometry and every mesh setting, not with a solver's settings
- no vacuum box, no imported layer or no metal is an error
"""
import pytest

from backend.services.geometry_export import compute_ground
from backend.services.mesh import mesher
from backend.services.mesh import spec as ms
from backend.tests.unit.test_palace import SETTINGS, design  # noqa: F401  (the design fixture)


def _build(design, tmp_path, **kw):  # noqa: F811
    return ms.build(design, {**SETTINGS, **kw}, str(tmp_path / 'd.gds'))[0]


def test_the_spec_is_geometry_and_mesh_settings_only(design, tmp_path):  # noqa: F811
    s = _build(design, tmp_path, palace_electrostatic={'mesh_min_um': 9, 'order': 4})
    assert set(s) == {'version', 'name', 'gds', 'top_cell', 'units', 'grid_um', 'layers', 'substrate', 'domain', 'nets',
                      'mesh'}
    assert s['grid_um'] == 0.001  # the default GDS grid, which the mesher cuts on
    assert s['mesh']['min_um'] is None  # a Palace tab's value is not the mesh's
    assert s['mesh']['freq_ghz'] == 10.0 and s['mesh']['per_wavelength'] == 3.0
    assert sorted(n['name'] for n in s['nets']['signals']) == ['Q1', 'Q1_2', 'Q2']


def test_the_mesh_tab_sets_sizes_and_the_wavelength(design, tmp_path):  # noqa: F811
    s = _build(design, tmp_path, mesh={'mesh_min_um': 2, 'mesh_max_um': 80, 'freq_ghz': 6,
                                       'per_wavelength': 10, 'use_mesh_rules': False})
    assert s['mesh'] == {'min_um': 2.0, 'max_um': 80.0, 'edge_cells': 4.0, 'growth': 0.3, 'freq_ghz': 6.0,
                         'per_wavelength': 10.0, 'rules': []}
    tuned = _build(design, tmp_path, mesh={'edge_cells': 6, 'growth': 0.5})
    assert (tuned['mesh']['edge_cells'], tuned['mesh']['growth']) == (6.0, 0.5)
    # blank wavelength fields (null from the page): no limit; missing ones: the defaults
    blank = _build(design, tmp_path, mesh={'freq_ghz': None, 'per_wavelength': ''})
    assert blank['mesh']['freq_ghz'] is None and blank['mesh']['per_wavelength'] is None
    sizes = _build(design, tmp_path, mesh={'mesh_min_um': None})
    assert sizes['mesh']['min_um'] is None and sizes['mesh']['freq_ghz'] == 10.0 and sizes['mesh']['per_wavelength'] == 3.0


def test_an_all_ground_design_still_has_a_spec(tmp_path):
    shapes = [{'id': 0, 'component': 'G', 'element': 'cut', 'kind': 'poly', 'layer': 1, 'chip': 'main', 'subtract': True,
               'helper': False, 'polygons': [[[-0.2, -0.2], [0.2, -0.2], [0.2, 0.2], [-0.2, 0.2], [-0.2, -0.2]]],
               'lines': []}]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    d = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': compute_ground(chips, shapes), 'components': []}
    s = ms.build(d, SETTINGS, str(tmp_path / 'g.gds'))[0]
    assert s['nets']['signals'] == [] and s['nets']['ground']
    size = mesher.sizing(s)
    assert size['min_um'] > 0 and size['far_um'] >= size['min_um']


@pytest.mark.parametrize('model,match', [
    ({'include_vacuum_box': False}, 'needs the vacuum box'),
    ({'layers': [{'layer': 1, 'include': False}]}, 'No GDS layer is imported'),
    # the process thicknesses are the user's: a blank one is refused, naming the field
    ({'substrate_thickness': ''}, r'Set the substrate thickness \(Model & GDS tab, Substrate, Thickness\)'),
    ({'layers': [{'layer': 1, 'name': 'm1', 'model': 'solid', 'thickness': None}]}, r'Set the thickness of layer 1 \(m1\), a 3D solid'),
])
def test_bad_geometry_settings_are_refused(design, tmp_path, model, match):  # noqa: F811
    with pytest.raises(ms.MeshSpecError, match=match):
        ms.build(design, {**SETTINGS, 'model': {**SETTINGS['model'], **model}}, str(tmp_path / 'd.gds'))


def test_signature_follows_the_geometry_and_mesh_settings_not_a_solver(design, tmp_path):  # noqa: F811
    a = _build(design, tmp_path)
    assert ms.signature(a) == ms.signature(_build(design, tmp_path, palace_electrostatic={'order': 3}))
    for mesh in ({'mesh_min_um': 1}, {'freq_ghz': 20}, {'per_wavelength': 5}, {'edge_cells': 6},
                 {'growth': 0.5}):
        assert ms.signature(a) != ms.signature(_build(design, tmp_path, mesh=mesh)), mesh
    assert ms.signature(a) == ms.signature({**a, 'mesh': {**a['mesh'], 'prebuilt': True}})


def test_the_gds_grid_changes_the_signature_and_a_spec_without_one_keeps_its_own(design, tmp_path):  # noqa: F811
    a = {k: v for k, v in _build(design, tmp_path).items() if k != 'grid_um'}
    assert ms.signature(a) == ms.signature({**a, 'grid_um': None})
    assert ms.signature(a) != ms.signature({**a, 'grid_um': 0.0005})
    assert ms.signature({**a, 'grid_um': 0.0005}) != ms.signature({**a, 'grid_um': 0.001})


# ---------------------------------------------------------------- the wavelength limit

def _spec(freq=10.0, per=3.0, eps=11.45, min_um=None, max_um=None, span=2000.0):
    return {'nets': {'signals': [{'bbox_um': [0, 0, 100, 20]}], 'ground': []},
            'domain': {'metal_bounds_um': [0, 0, span, span]}, 'substrate': {'permittivity': eps},
            'mesh': {'min_um': min_um, 'max_um': max_um, 'freq_ghz': freq, 'per_wavelength': per}}


def test_wavelength_limits_in_vacuum_and_substrate():
    lam = mesher.wavelength_limits(_spec(freq=10, per=3, eps=9))
    assert lam['lambda0_um'] == pytest.approx(29979.2458)
    assert lam['vacuum_um'] == pytest.approx(29979.2458 / 3)
    assert lam['substrate_um'] == pytest.approx(29979.2458 / 9)  # lambda / sqrt(9) / 3
    assert mesher.wavelength_limits(_spec(freq=None)) is None
    assert mesher.wavelength_limits(_spec(per=None)) is None
    assert mesher.wavelength_limits(_spec(freq=0)) is None


def test_the_wavelength_caps_the_far_and_substrate_sizes():
    free = mesher.sizing(_spec(freq=None, max_um=5000))
    assert free['far_um'] == 5000 and free['substrate_um'] == 2500 and free['wavelength'] is None
    capped = mesher.sizing(_spec(freq=100, per=10, eps=9, max_um=5000))  # lambda0 = 2998 um
    assert capped['far_um'] == pytest.approx(299.79246)
    assert capped['substrate_um'] == pytest.approx(99.93082)
    loose = mesher.sizing(_spec(freq=1, per=3, max_um=50))  # the limit (100 mm) is far above the settings
    assert loose['far_um'] == 50 and loose['substrate_um'] == 25


def test_the_floor_never_exceeds_the_wavelength_limit():
    s = mesher.sizing(_spec(freq=1000, per=10, eps=1, min_um=100, max_um=500))  # lambda0 / 10 = 29.98 um
    assert s['far_um'] == pytest.approx(29.979, rel=1e-3) and s['min_um'] == pytest.approx(29.979, rel=1e-3)


def test_without_a_far_size_the_wavelength_alone_limits_the_far_field():
    s = mesher.sizing(_spec(freq=10, per=3, eps=9, max_um=None))  # lambda0 = 29979 um
    assert s['far_um'] == pytest.approx(29979.2458 / 3) and s['substrate_um'] == pytest.approx(29979.2458 / 9)
    plain = mesher.sizing(_spec(freq=None, max_um=None, span=2000))  # no wavelength: from the chip size
    assert plain['far_um'] == pytest.approx(250) and plain['substrate_um'] == pytest.approx(125)


def test_the_grading_grows_linearly_from_each_edge_size():
    size = {'far_um': 305.0, 'growth': 0.3}
    assert mesher.grading_distance(size, 5.0) == pytest.approx(1000.0)  # (305 - 5) / 0.3, not cut to the chip size
    assert mesher.grading_distance({'far_um': 6.0, 'growth': 0.3}, 5.0) == pytest.approx(50.0)  # >= 10 edge sizes
    assert mesher.grading_distance({'far_um': 305.0, 'growth': 0.6}, 5.0) == pytest.approx(500.0)


def test_the_grading_starts_at_the_metal_edges_inside_the_chip_not_its_outline():
    from shapely.geometry import box

    foot = box(0, 0, 100, 100)
    ground = box(0, 0, 100, 100).difference(box(40, 0, 60, 100))  # a plane up to the chip edge, cut by a slot
    trace = box(48, 0, 52, 100)  # a center conductor in the slot, ending on the chip edge
    lines = mesher.metal_edges(list(getattr(ground, 'geoms', [ground])) + [trace], foot)
    xs = sorted({round(c[0], 3) for line in lines for c in line.coords})
    assert xs == [40.0, 48.0, 52.0, 60.0]  # the four edges facing the gaps
    assert sum(line.length for line in lines) == pytest.approx(400.0, abs=0.2)  # none of the chip outline (ends trimmed 0.01 um)
    assert mesher.metal_edges([], foot) is None


def test_dropping_the_helper_edges_keeps_a_surface_group_with_the_same_tag(tmp_path):
    """Gmsh numbers each dimension's physical groups on their own: the helper edges (1D, tag 2) and a band of the metal
    (2D, tag 2) can share a tag. Only the helper's line elements and name go; the band, the volume and every element in
    two groups stay as written (renumbered)."""
    msh = tmp_path / 'mesh.msh'
    msh.write_text('\n'.join([
        '$MeshFormat', '2.2 0 8', '$EndMeshFormat',
        '$PhysicalNames', '4', '1 2 "metal_edges"', '2 2 "conductor_q@refine_region_1_23"', '2 3 "substrate___vacuum"',
        '3 1 "substrate"', '$EndPhysicalNames',
        '$Nodes', '4', '1 0 0 0', '2 1 0 0', '3 0 1 0', '4 0 0 1', '$EndNodes',
        '$Elements', '5',
        '1 1 2 2 7 1 2',          # helper edge: 1D group 2 - goes
        '2 2 2 2 9 1 2 3',        # band triangle: 2D group 2 - stays
        '3 2 2 3 9 1 2 3',        # the same triangle in the interface - stays
        '4 4 2 1 1 1 2 3 4',      # a tetrahedron - stays
        '5 1 2 2 7 2 3',          # another helper edge - goes
        '$EndElements', '']))
    mesher.drop_groups(msh, mesher.extra_group)
    text = msh.read_text()
    assert 'metal_edges' not in text and '"conductor_q@refine_region_1_23"' in text
    lines = text.splitlines()
    els = lines[lines.index('$Elements') + 2:lines.index('$EndElements')]
    assert lines[lines.index('$Elements') + 1] == '3'
    assert els == ['1 2 2 2 9 1 2 3', '2 2 2 3 9 1 2 3', '3 4 2 1 1 1 2 3 4']
    assert lines[lines.index('$PhysicalNames') + 1] == '3'


def test_the_extra_groups_are_the_helper_edges_and_surface_volume_interfaces():
    """Meshwell 2.5 also writes each metal / gap surface's interfaces with the substrate and the vacuum: the same facets
    as the surface itself - dropped, like the helper edges; the volumes' own interfaces stay."""
    for name in ('metal_edges', 'conductor_ground___substrate', 'conductor_ground@refine_band_1_0___vacuum',
                 'refine_gap_1_4___substrate'):
        assert mesher.extra_group(name), name
    for name in ('substrate___vacuum', 'vacuum___None', 'substrate', 'vacuum', 'conductor_ground',
                 'conductor_q@refine_region_1_23', 'refine_gap_1_4'):
        assert not mesher.extra_group(name), name


# ---------------------------------------------------------------- the edge sizes from the local width

SIZE = {'min_um': 0.2, 'far_um': 1000.0, 'substrate_um': 300.0, 'edge_cells': 4.0, 'growth': 0.3}


def _cpw():
    """A CPW across a 400 x 200 chip (10 um trace, 6 um gaps) and a 100 um pad in a 20 um pocket."""
    from shapely.geometry import box

    ground = box(0, 0, 400, 200).difference(box(194, 0, 216, 200)).difference(box(30, 30, 170, 170))
    return box(0, 0, 400, 200), list(getattr(ground, 'geoms', [ground])) + [box(200, 0, 210, 200), box(50, 50, 150, 150)]


def _classes(size=SIZE):
    from shapely.ops import unary_union

    foot, metal = _cpw()
    return mesher.edge_classes(mesher.metal_edges(metal, foot), unary_union(metal).boundary, size)


def test_a_gds_keyhole_polygon_becomes_a_polygon_with_a_real_hole():
    """gdstk writes a hole as a zero-width cut from the outline (a keyhole): two coincident edges OpenCASCADE cannot
    fragment. Cleaned, it is one valid polygon with an interior ring; a valid polygon is kept as it is."""
    from shapely.geometry import Polygon, box

    keyhole = Polygon([(0, 0), (100, 0), (100, 100), (0, 100), (0, 50), (40, 50), (40, 60), (60, 60), (60, 40),
                       (40, 40), (40, 50), (0, 50)])
    assert not keyhole.is_valid
    (clean,) = mesher.clean_polygon(keyhole)
    assert clean.is_valid and len(clean.interiors) == 1 and clean.area == pytest.approx(9600.0)
    plain = box(0, 0, 10, 10)
    assert mesher.clean_polygon(plain) == [plain]


def test_edges_are_cut_into_short_straight_pieces():
    from shapely.geometry import LineString

    pieces = mesher.edge_pieces([LineString([(0, 0), (50, 0), (50, 5)])], piece_um=20.0)
    assert len(pieces) == 4  # 50 um in three pieces, then the 5 um side
    assert pieces[:, 2].max() == pytest.approx(50.0) and (abs(pieces[:, 2] - pieces[:, 0]) <= 20.0 + 1e-9).all()


def test_the_local_width_is_the_narrower_of_the_gap_and_the_trace():
    import numpy as np
    from shapely.geometry import box

    metal = box(0, 0, 100, 10).union(box(0, 16, 100, 1000))  # a 10 um trace under a 6 um gap
    piece = np.array([[40.0, 10.0, 60.0, 10.0]])  # on the trace's top edge
    assert mesher.local_widths(piece, metal.boundary, reach=200.0)[0] == pytest.approx(6.0, abs=0.01)
    wide = box(0, 0, 100, 10).union(box(0, 40, 100, 1000))  # the gap 30 um: now the trace (10 um) is narrower
    assert mesher.local_widths(piece, wide.boundary, reach=200.0)[0] == pytest.approx(10.0, abs=0.01)
    alone = box(-1000, -500, 1000, 10)  # a big pad facing nothing above it, its sides far away
    assert mesher.local_widths(piece, alone.boundary, reach=200.0)[0] == pytest.approx(200.0)


def test_a_corner_beside_the_piece_counts_not_only_what_is_straight_across():
    import numpy as np
    from shapely.geometry import box

    pad = box(20, 10, 120, 110)  # its corner 20 um across and 10.5 um beside the piece's middle
    piece = np.array([[0.0, 0.0, 0.0, -1.0]])  # a vertical piece, its middle at (0, -0.5)
    w = mesher.local_widths(piece, pad.boundary, reach=200.0)[0]
    assert 20.0 < w < 30.0  # straight across it misses the pad (200 um); the 30 degree ray finds it


def test_each_edge_gets_its_local_width_over_the_elements_across_it():
    classes = _classes()
    sizes = [h for h, _ in classes]
    assert sizes == sorted(sizes) and sizes[0] == pytest.approx(0.2 * 2 ** 2.75)  # 6 um / 4 = 1.5 -> step 1.345
    finest = {round(c[0]) for line in classes[0][1] for c in line.coords}
    assert finest == {194, 200, 210, 216}  # the CPW's four edges, its gaps the narrowest
    assert max(sizes) <= 20.0 / 4  # the pad's pocket (20 um) at most 5 um
    assert sum(len(lines) for _, lines in classes) == 4 * 10 + 4 * 5 + 4 * 7  # every piece once: CPW 4 x 200, pad 4 x 100, pocket 4 x 140 in 20 um


def test_more_elements_across_or_a_higher_floor_change_the_edge_sizes():
    finer = _classes({**SIZE, 'edge_cells': 8.0})
    assert finer[0][0] == pytest.approx(0.2 * 2 ** 1.75)  # 6 / 8 = 0.75 -> step 0.673
    floored = _classes({**SIZE, 'min_um': 2.0})
    assert floored[0][0] == 2.0  # the CPW's 1.5 um held to the floor
    capped = _classes({**SIZE, 'far_um': 3.0, 'substrate_um': 3.0})
    assert max(h for h, _ in capped) <= 3.0
