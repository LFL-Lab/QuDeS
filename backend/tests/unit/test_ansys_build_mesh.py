"""ansys_build mesh operations: the Model-tab meshes (junction sheets, all
metal, substrate), the user's fine-mesh rules on signal metal (whole bodies,
imprinted regions), ground-plane bands imprinted on the plane (one body), and gap
fills - against the fake AEDT in fake_aedt.py.

Rule of thumb pinned here: every length mesh on metal or sheets is a
*surface* mesh (inside_selection=False) - "refine inside" on a sheet has no
volume and AEDT silently leaves it at the default size. Only vacuum gap
fills in HFSS get a volume ('inside') mesh.
"""
import pytest
import shapely.geometry as sg
from fake_aedt import FakeApp, default_gds, default_model, layer_row, make_builder, \
    world_with_metal

GEO = {'substrate': 'substrate', 'vacuum_box': 'vacuum_box', 'box_bounds': [-0.5, -0.5, -1.0, 0.5, 0.5, 1.0]}


def _imported(model=None, paths=None, bodies=None):
    """Builder + app with layer 1 (pad + ground) already imported."""
    gds = default_gds()
    if bodies:
        for body, extra in zip(gds['bodies'][1], bodies):
            body.update(extra)
    b, logs = make_builder(model=model, paths=paths, gds=gds)
    app = FakeApp(world_with_metal())
    metal = b.import_metal(app, 'hfss')
    app.world.calls.clear()
    return b, app, metal, logs


# ---------------------------------------------------------------- Builder.mesh()


def test_junction_sheets_grouped_by_length_as_surface_meshes():
    """Junction sheets: one length mesh per distinct length (each junction's own fine mesh), on the surface - a
    sheet has no inside. A junction without one gets none, whatever the tab holds (there is no tab-wide length)."""
    app = FakeApp()
    b, logs = make_builder()
    jjs = [{'sheet': 'JJ1', 'mesh_um': 0.5}, {'sheet': 'JJ2', 'mesh_um': None}, {'sheet': 'JJ3', 'mesh_um': 0.5},
           {'sheet': 'JJ4', 'mesh_um': 2}]
    b.mesh(app, jjs, {}, GEO, {'mesh_jj': 7})  # a mesh_jj key in the settings is ignored
    m = app.world.meshes()
    assert list(m) == ['mesh_jj_1', 'mesh_jj_2']  # sorted by length
    assert m['mesh_jj_1'].args[0] == ['JJ1', 'JJ3'] and m['mesh_jj_1']['maximum_length'] == '0.5um'
    assert m['mesh_jj_2'].args[0] == ['JJ4'] and m['mesh_jj_2']['maximum_length'] == '2um'
    assert all(c['inside_selection'] is False and c['maximum_elements'] is None for c in m.values())
    assert '  mesh: 0.5 um on 2 junction sheet(s)' in logs


def test_single_junction_length_is_named_mesh_jj():
    app = FakeApp()
    b, _ = make_builder()
    b.mesh(app, [{'sheet': 'JJ1', 'mesh_um': 1}], {}, GEO, {})
    assert list(app.world.meshes()) == ['mesh_jj']


def test_junctions_without_any_mesh_length_get_none():
    app = FakeApp()
    b, _ = make_builder()
    b.mesh(app, [{'sheet': 'JJ1'}], {}, GEO, {})
    assert not app.world.calls


def test_metal_and_substrate_meshes():
    """mesh_metal: a surface mesh on every metal object (signal and ground);
    mesh_substrate: a volume mesh (AEDT's default inside) on the substrate."""
    app = FakeApp()
    b, _ = make_builder()
    b.mesh(app, [], {'m': ['m_1', 'm_2'], 'n': ['n_1']}, GEO, {'mesh_metal': 5, 'mesh_substrate': 50})
    m = app.world.meshes()
    assert m['mesh_metal'].args[0] == ['m_1', 'm_2', 'n_1'] and m['mesh_metal']['inside_selection'] is False
    assert m['mesh_metal']['maximum_length'] == '5um'
    assert m['mesh_substrate'].args[0] == ['substrate'] and m['mesh_substrate']['inside_selection'] is True
    assert m['mesh_substrate']['maximum_length'] == '50um'


# ---------------------------------------------------------------- metal_mesh: bodies


def test_signal_bodies_with_a_rule_length_get_a_surface_mesh():
    """Fine-mesh rules that cover a whole signal body (obj_body mesh_um):
    one surface mesh per length on those bodies. Ground bodies never get a
    whole-object mesh (it would refine the entire plane)."""
    b, app, metal, logs = _imported(bodies=[{'mesh_um': 2}, {'mesh_um': 1}])
    b.metal_mesh(app, metal)
    m = app.world.meshes()
    assert list(m) == ['mesh_signal_1']
    assert m['mesh_signal_1'].args[0] == ['metal_1'] and m['mesh_signal_1']['maximum_length'] == '2um'
    assert m['mesh_signal_1']['inside_selection'] is False
    assert '  mesh: 2 um on 1 signal body(ies)' in logs


def test_metal_mesh_without_rules_does_nothing():
    b, app, metal, _ = _imported()
    b.metal_mesh(app, metal)
    assert not app.world.calls


# ---------------------------------------------------------------- metal_mesh: regions


def _regions(b, app, entries, layer_gds=103):
    b.regions = {1: entries}
    b.region_layers = {1: layer_gds}
    b.paths['region_gds'] = 'regions.gds'
    app.world.gds[('regions.gds', layer_gds)] = [e['polygon'].bounds for e in entries]


def test_region_outline_is_imprinted_and_inner_faces_meshed():
    """A rule on part of a body: its outline (from a GDS written for it) is
    imported as a solid slightly taller than the metal (it cuts the top and
    bottom faces without sharing them), imprinted on the bodies it touches
    (they stay single objects), and the faces entirely inside get the mesh."""
    b, app, metal, logs = _imported()
    poly = sg.box(-90, -40, -30, 40)
    _regions(b, app, [{'polygon': poly, 'mesh_um': 1, 'rule': 'R1'}])
    inner = app.world.add_rect_face_um('metal_1', -80, -30, -40, 30, 0.15)
    app.world.add_rect_face_um('metal_1', -100, -50, -20, 50, 0.25)  # whole top: not inside
    b.metal_mesh(app, metal)
    (imp,) = app.world.find('import_gds_3d')
    assert imp.args[0] == 'regions.gds' and imp.args[1] == {103: (pytest.approx(-0.05), pytest.approx(0.25))}
    (ip,) = app.world.find('modeler.imprint')
    assert ip.args[0] == ['metal_1']  # the ground body does not touch the region
    assert ip['keep_originals'] is False
    m = app.world.meshes()['mesh_metal_region_1']
    assert m.args[0] == [inner.id] and m['maximum_length'] == '1um' and m['inside_selection'] is False
    assert '  mesh: 1 um on 1 metal face(s) (R1) (layer 1)' in logs


def test_region_on_a_sheet_layer_is_imported_flat():
    b, app, metal, _ = _imported(model=default_model(layers=[layer_row(model='sheet', elevation=1)]))
    _regions(b, app, [{'polygon': sg.box(-90, -40, -30, 40), 'mesh_um': 1}])
    b.metal_mesh(app, metal)
    assert app.world.find('import_gds_3d')[0].args[1] == {103: (1.0, 0.0)}


def test_overlapping_regions_give_shared_faces_to_the_finest_mesh():
    """Neighboring rules' outlines may overlap: a face inside both goes to
    the finer length only; a coarser rule left with no face is warned."""
    b, app, metal, _ = _imported()
    fine = {'polygon': sg.box(-90, -40, -30, 40), 'mesh_um': 1}
    coarse = {'polygon': sg.box(-95, -45, -25, 45), 'mesh_um': 3}
    _regions(b, app, [coarse, fine])
    f = app.world.add_rect_face_um('metal_1', -80, -30, -40, 30, 0.15)
    b.metal_mesh(app, metal)
    m = app.world.meshes()
    assert list(m) == ['mesh_metal_region_1'] and m['mesh_metal_region_1'].args[0] == [f.id]
    assert m['mesh_metal_region_1']['maximum_length'] == '1um'
    assert b.warnings == ['No metal faces found inside a fine-mesh outline on layer 1.']


def test_leftover_region_tools_are_deleted():
    b, app, metal, _ = _imported()
    app.modeler.imprint_consumes_tools = False
    _regions(b, app, [{'polygon': sg.box(-90, -40, -30, 40), 'mesh_um': 1}])
    b.metal_mesh(app, metal)
    (d,) = app.world.find('modeler.delete')
    assert len(d.args[0]) == 1 and d.args[0][0].startswith('regions_L103_')


def test_region_import_producing_nothing_is_skipped_with_a_warning():
    b, app, metal, _ = _imported()
    _regions(b, app, [{'polygon': sg.box(-90, -40, -30, 40), 'mesh_um': 1}])
    app.world.gds[('regions.gds', 103)] = []
    b.metal_mesh(app, metal)
    assert b.warnings == ['Fine-mesh metal outline import produced nothing on layer 1 - skipped.']
    assert not app.world.find('modeler.imprint')


def test_region_away_from_all_signal_metal_is_not_imported():
    """Only bodies the region lies on are targets; none -> nothing done."""
    b, app, metal, _ = _imported()
    _regions(b, app, [{'polygon': sg.box(200, 200, 250, 250), 'mesh_um': 1}])  # on the ground body only
    b.metal_mesh(app, metal)
    assert not app.world.find('import_gds_3d')


# ---------------------------------------------------------------- ground bands


def _bands(b, app, entries, strips, layer_gds=101):
    b.bands = {1: entries}
    b.band_layers = {1: layer_gds}
    b.paths['band_gds'] = 'bands.gds'
    app.world.gds[('bands.gds', layer_gds)] = list(strips)


def test_ground_bands_are_imprinted_on_the_plane_which_stays_one_body():
    """Each band strip's outline is imported (as a region's: a tool a little taller than the metal), imprinted on the
    ground plane - which stays one object, one conductor (a terminal port's reference is the plane, not its strips) -
    and the plane's faces inside each strip get its length. No strip is cut out, renamed or made a conductor."""
    b, app, metal, logs = _imported()
    e1 = {'polygon': sg.box(20, -10, 40, 10), 'mesh_um': 2, 'rule': 'R1'}
    e2 = {'polygon': sg.box(20, 100, 40, 140), 'mesh_um': 5}
    _bands(b, app, [e1, e2], [(20, -10, 40, 10), (20, 100, 40, 140)])
    f1 = app.world.add_rect_face_um('metal_2', 22, -8, 38, 8, 0.15)
    f2 = app.world.add_rect_face_um('metal_2', 22, 102, 38, 138, 0.15)
    b.metal_mesh(app, metal)
    (imp,) = app.world.find('import_gds_3d')
    assert imp.args == ('bands.gds', {101: (pytest.approx(-0.05), pytest.approx(0.25))})
    (ip,) = app.world.find('modeler.imprint')
    assert ip.args[0] == ['metal_2'] and ip['keep_originals'] is False
    assert not app.world.find('modeler.subtract') and not app.world.find('set_material')
    assert b.ground_objects(metal) == ['metal_2']
    m = app.world.meshes()
    assert m['mesh_ground_band_1'].args[0] == [f1.id] and m['mesh_ground_band_1']['maximum_length'] == '2um'
    assert m['mesh_ground_band_2'].args[0] == [f2.id] and m['mesh_ground_band_2']['maximum_length'] == '5um'
    assert all(c['inside_selection'] is False for c in m.values())
    assert '  mesh: 2 um on 1 ground face(s) (R1) (layer 1)' in logs


def test_nested_gradient_strips_mesh_their_own_faces_finest_first():
    """A gradient band is concentric strips: each ring's faces (all vertices inside it) get its own length."""
    b, app, metal, _ = _imported()
    inner = {'polygon': sg.box(-30, -30, 30, 30).difference(sg.box(-10, -10, 10, 10)), 'mesh_um': 2}
    outer = {'polygon': sg.box(-35, -35, 35, 35).difference(sg.box(-30, -30, 30, 30)), 'mesh_um': 7}
    b.obj_body['metal_1']['is_ground'] = True  # the pad region stands in for the plane here
    _bands(b, app, [outer, inner], [(-30, -30, 30, 30), (-35, -35, 35, 35)])
    fi = app.world.add_rect_face_um('metal_1', -30, -30, -10, 30, 0.15)
    fo = app.world.add_rect_face_um('metal_1', -35, -35, -30, 35, 0.15)
    b.metal_mesh(app, metal)
    m = app.world.meshes()
    assert (m['mesh_ground_band_1'].args[0], m['mesh_ground_band_1']['maximum_length']) == ([fi.id], '2um')
    assert (m['mesh_ground_band_2'].args[0], m['mesh_ground_band_2']['maximum_length']) == ([fo.id], '7um')


def test_bands_on_a_sheet_layer_are_imported_flat():
    b, app, metal, _ = _imported(model=default_model(layers=[layer_row(model='sheet')]))
    _bands(b, app, [{'polygon': sg.box(20, -10, 40, 10), 'mesh_um': 2}], [(20, -10, 40, 10)])
    b.metal_mesh(app, metal)
    assert app.world.find('import_gds_3d')[0].args[1] == {101: (0.0, 0.0)}


def test_band_import_producing_nothing_warns():
    b, app, metal, _ = _imported()
    _bands(b, app, [{'polygon': sg.box(20, -10, 40, 10), 'mesh_um': 2}], [])
    b.metal_mesh(app, metal)
    assert b.warnings == ['Fine-mesh ground outline import produced nothing on layer 1 - skipped.']
    assert not app.world.find('modeler.imprint')


def test_bands_skipped_without_ground_file_or_ground_metal():
    """No band GDS written, or no ground body on the layer: nothing."""
    b, app, metal, _ = _imported()
    b.bands = {1: [{'polygon': sg.box(20, -10, 40, 10), 'mesh_um': 2}]}
    b.band_layers = {1: 101}
    b.ground_bands(app, metal)  # no paths['band_gds']
    b.paths['band_gds'] = 'bands.gds'
    b.obj_body['metal_2']['is_ground'] = False
    b.ground_bands(app, metal)
    assert not app.world.calls


# ---------------------------------------------------------------- gaps


def _gaps(b, app, entries, fills, layer_gds=102):
    b.gaps = {1: entries}
    b.gap_layers = {1: layer_gds}
    b.paths['gap_gds'] = 'gaps.gds'
    app.world.gds[('gaps.gds', layer_gds)] = list(fills)


def test_gap_on_a_solid_layer_is_a_meshed_vacuum_fill_cut_from_the_box():
    """HFSS, solid metal: the gap becomes a vacuum object as thick as the
    metal (<layer>_gap<k>), subtracted from the vacuum box (one vacuum, not
    two overlapping), with a volume length mesh inside it - the gap's
    fields are what matter."""
    b, app, metal, logs = _imported()
    _gaps(b, app, [{'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1, 'rule': 'G1'}], [(-20, -10, 20, 10)])
    b.gap_mesh(app, GEO, 'hfss')
    assert app.world.find('import_gds_3d')[0].args == ('gaps.gds', {102: (0.0, pytest.approx(0.15))})
    assert app.modeler['metal_gap1'].material_name == 'vacuum'
    (sub,) = app.world.find('modeler.subtract')
    assert sub.args == ('vacuum_box', ['metal_gap1']) and sub['keep_originals'] is True
    m = app.world.meshes()['mesh_gap_L1_1']
    assert m.args[0] == ['metal_gap1'] and m['inside_selection'] is True and m['maximum_length'] == '1um'
    assert logs[-1] == '  mesh: 1 um inside 1 gap vacuum fill(s), 150 nm thick (G1) (layer 1)'


def test_q3d_gap_fill_gets_a_surface_mesh():
    """Q3D's capacitance mesh lives on surfaces and interfaces: the fill is
    still cut from the box, but meshed on its faces."""
    b, app, metal, _ = _imported()
    _gaps(b, app, [{'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1}], [(-20, -10, 20, 10)])
    b.gap_mesh(app, GEO, 'q3d')
    assert app.world.find('modeler.subtract')
    assert app.world.meshes()['mesh_gap_L1_1']['inside_selection'] is False


def test_gap_on_a_sheet_layer_in_hfss_is_scored_on_the_substrate():
    """HFSS, a 2D sheet layer on the substrate: the gap's outline is imprinted on the substrate's top face (flat, at
    the layer's z) and the faces inside get the length - no object for the gap."""
    b, app, metal, logs = _imported(model=default_model(layers=[layer_row(model='sheet')]))
    app.world.add_object('substrate', [-0.5, -0.5, -0.43, 0.5, 0.5, 0.0])
    _gaps(b, app, [{'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1, 'obj': 'Q1', 'what': 'gap', 'lvl': 0}],
          [(-20, -10, 20, 10)])
    face = app.world.add_rect_face_um('substrate', -18, -8, 18, 8, 0.0)
    b.gap_mesh(app, GEO, 'hfss')
    assert app.world.find('import_gds_3d')[0].args[1] == {102: (0.0, 0.0)}
    (ip,) = app.world.find('modeler.imprint')
    assert ip.args[0] == ['substrate'] and ip['keep_originals'] is False
    m = app.world.meshes()['mesh_Q1_gap_lvl0']
    assert m.args[0] == [face.id] and m['maximum_length'] == '1um' and m['inside_selection'] is False
    assert not any('_gap' in n for n in app.modeler.object_names)
    assert logs[-1] == '  mesh: 1 um on 1 gap face(s) (layer 1)'


@pytest.mark.parametrize('tool,elevation', [('q3d', 0), ('hfss', 2)])
def test_gap_on_a_sheet_layer_otherwise_is_a_surface_meshed_sheet(tool, elevation):
    """Q3D, or a sheet above the substrate: a plain sheet over the gap (no material, no boundary, nothing
    subtracted) with a surface mesh."""
    b, app, metal, logs = _imported(model=default_model(layers=[layer_row(model='sheet', elevation=elevation)]))
    _gaps(b, app, [{'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1}], [(-20, -10, 20, 10)])
    b.gap_mesh(app, GEO, tool)
    assert app.world.find('import_gds_3d')[0].args[1] == {102: (float(elevation), 0.0)}
    assert not app.world.find('set_material') and not app.world.find('modeler.subtract')
    assert app.world.meshes()['mesh_gap_L1_1']['inside_selection'] is False
    assert logs[-1] == '  mesh: 1 um on 1 gap sheet(s) (layer 1)'


def test_gap_fills_grouped_by_length():
    b, app, metal, _ = _imported()
    e1 = {'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1}
    e2 = {'polygon': sg.box(100, -10, 140, 10), 'mesh_um': 3}
    _gaps(b, app, [e1, e2], [(100, -10, 140, 10), (-20, -10, 20, 10), (101, -9, 139, 9)])
    b.gap_mesh(app, GEO, 'hfss')
    m = app.world.meshes()
    assert m['mesh_gap_L1_1']['maximum_length'] == '1um' and len(m['mesh_gap_L1_1'].args[0]) == 1
    assert m['mesh_gap_L1_2']['maximum_length'] == '3um' and len(m['mesh_gap_L1_2'].args[0]) == 2


def test_gap_import_producing_nothing_warns():
    b, app, metal, _ = _imported()
    _gaps(b, app, [{'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1}], [])
    b.gap_mesh(app, GEO, 'hfss')
    assert b.warnings == ['Gap fine-mesh import produced nothing on layer 1 - no gap refinement.']


def test_no_gaps_or_no_gap_file_does_nothing():
    b, app, metal, _ = _imported()
    b.gap_mesh(app, GEO, 'hfss')
    b.gaps = {1: [{'polygon': sg.box(0, 0, 1, 1), 'mesh_um': 1}]}
    b.gap_mesh(app, GEO, 'hfss')  # no paths['gap_gds']
    b.paths['gap_gds'] = 'gaps.gds'
    b.gap_mesh(app, GEO, 'hfss')  # no gap GDS layer for layer 1
    assert not app.world.calls


def test_fine_mesh_ops_and_gap_objects_are_named_object_kind_level():
    """What the plan tagged is named <object>_<metal|ground|gap>_lvl<X> (X: the band division, 0 for a single band),
    a repeat getting _2: a band's mesh operation mesh_Q1_ground_lvl1, a gap fill Q1_gap_lvl0; untagged entries keep
    mesh_ground_band_<k> / <layer>_gap<k>."""
    b, app, metal, _ = _imported()
    e1 = {'polygon': sg.box(20, -10, 40, 10), 'mesh_um': 2, 'rule': 'R1', 'obj': 'Q1', 'what': 'ground', 'lvl': 1}
    e2 = {'polygon': sg.box(20, 100, 40, 140), 'mesh_um': 5, 'rule': 'R1', 'obj': 'Q1', 'what': 'ground', 'lvl': 1}
    _bands(b, app, [e1, e2], [(20, -10, 40, 10), (20, 100, 40, 140)])
    app.world.add_rect_face_um('metal_2', 22, -8, 38, 8, 0.15)
    app.world.add_rect_face_um('metal_2', 22, 102, 38, 138, 0.15)
    b.metal_mesh(app, metal)
    assert list(app.world.meshes()) == ['mesh_Q1_ground_lvl1', 'mesh_Q1_ground_lvl1_2']
    _gaps(b, app, [{'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1, 'obj': 'Q1', 'what': 'gap', 'lvl': 0},
                   {'polygon': sg.box(-20, 30, 20, 40), 'mesh_um': 1}], [(-20, -10, 20, 10), (-20, 30, 20, 40)])
    b.gap_mesh(app, GEO, 'hfss')
    assert {'Q1_gap_lvl0', 'metal_gap2'} <= set(app.modeler.object_names)


def test_the_core_inside_a_band_ring_gets_its_own_length_not_the_rings():
    """A region with a band inside its metal: the ring (finer, first) and the core it encloses. The core face's
    vertices all lie on the ring's inner edge, so the vertices alone would hand it to the ring - the point inside
    the face (from its edges) keeps it for the core."""
    b, app, metal, logs = _imported()
    ring = sg.box(-90, -40, -30, 40).difference(sg.box(-80, -30, -40, 30))
    core = sg.box(-80, -30, -40, 30)
    _regions(b, app, [{'polygon': core, 'mesh_um': 6}, {'polygon': ring, 'mesh_um': 1}])
    mm = lambda pts: [(x / 1000, y / 1000, 0.15 / 1000) for x, y in pts]  # noqa: E731
    outer, hole = [(-90, -40), (-30, -40), (-30, 40), (-90, 40)], [(-80, -30), (-40, -30), (-40, 30), (-80, 30)]
    f_ring = app.world.add_face('metal_1', mm(outer), holes=[mm(hole)])
    f_core = app.world.add_face('metal_1', mm(hole))
    b.metal_mesh(app, metal)
    m = app.world.meshes()
    assert (m['mesh_metal_region_1'].args[0], m['mesh_metal_region_1']['maximum_length']) == ([f_ring.id], '1um')
    assert (m['mesh_metal_region_2'].args[0], m['mesh_metal_region_2']['maximum_length']) == ([f_core.id], '6um')
    assert not b.warnings
