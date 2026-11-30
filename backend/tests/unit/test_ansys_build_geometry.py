"""ansys_build geometry: units, layer stack, substrate / vacuum box, materials,
GDS import of the metal and conductor assignment - against the fake AEDT in
fake_aedt.py (no Ansys needed).

Conventions pinned here that the rest of the build relies on: AEDT works in
mm, the build in um; the chip top surface is z = 0 with the substrate below;
imported objects are renamed <layer name>_<n> and tied back to the GDS body
they came from (which says whether it is ground, its components, its mesh).
"""
import pytest
from fake_aedt import GDS, GROUND, PAD, FakeApp, World, default_gds, default_model, layer_row, make_builder, \
    world_with_metal

from backend.services import ansys_build as ab
from backend.services.ansys_build import BuildError, Builder

# ---------------------------------------------------------------- small helpers


def test_mm_converts_numbers_and_lists():
    """_mm(): um -> AEDT model units (mm) for scalars and coordinate lists -
    every coordinate handed to AEDT goes through it."""
    assert ab._mm(1500) == 1.5
    assert ab._mm([1000, -250, 0]) == [1.0, -0.25, 0.0]
    assert ab._mm((1, 2)) == [0.001, 0.002]


def test_bbox_um_reads_aedt_bounding_boxes_in_um():
    """_bbox_um(): the way back - AEDT bounding boxes (mm) in um, so they can
    be compared with the GDS summary (um)."""
    app = FakeApp()
    obj = app.world.add_object('o', [0.001, 0.002, 0, 0.003, 0.004, 0.0002])
    assert _approx(ab._bbox_um(obj), [1, 2, 0, 3, 4, 0.2])


def test_safe_names_are_valid_aedt_identifiers():
    """_safe(): AEDT object / boundary names allow only [A-Za-z0-9_] and must
    start with a letter; empty names become 'obj'."""
    assert ab._safe('Q1/pad a') == 'Q1_pad_a'
    assert ab._safe('1abc') == 'n_1abc'
    assert ab._safe('__') == 'obj'
    assert ab._safe('') == 'obj'


def test_quantities_are_passed_in_aedt_form():
    """_q(): quantities as typed in the UI ('10 nH', '2 µF') lose their
    spaces and the micro sign, which AEDT variables reject."""
    assert ab._q('10 nH') == '10nH'
    assert ab._q('2 µF') == '2uF'
    assert ab._q(5) == '5'


def _approx(a, b, tol=1e-9):
    return all(abs(x - y) < tol for x, y in zip(a, b)) and len(a) == len(b)


# ---------------------------------------------------------------- layer stack


def test_layer_top_z_is_the_top_surface_of_a_solid_and_the_plane_of_a_sheet():
    """Junction and lumped-port sheets sit on the metal's *top* surface
    (their edges then lie on the conductors' top edges and AEDT sees them
    touching); for a 2D sheet layer that is simply the sheet plane."""
    b, _ = make_builder()
    assert b.layer_top_z(layer_row(elevation=1, thickness=200)) == pytest.approx(1.2)
    assert b.layer_top_z(layer_row(elevation=1, thickness=200, model='sheet')) == 1
    assert b.layer_top_z(layer_row(elevation=2, thickness=0)) == 2  # 0 thick = sheet
    assert b.layer_top_z(None) == 0.0  # layer not in the stack: chip surface


def test_layer_mid_z_centers_wave_ports_on_the_metal():
    """Wave ports stand on a box face centered on the conductor: the middle of
    a solid layer, the plane of a sheet."""
    b, _ = make_builder()
    assert b.layer_mid_z(layer_row(elevation=0, thickness=200)) == pytest.approx(0.1)
    assert b.layer_mid_z(layer_row(elevation=3, model='sheet')) == 3
    assert b.layer_mid_z(None) == 0.0


def test_layer_thickness_and_solid_rules():
    """The thickness is the user's (returned in um), 0 kept; a blank one is 0 for a 2D sheet and refused, naming the
    field, for a 3D solid (the app has none of its own). A layer is solid unless modeled as a sheet or 0 thick."""
    assert Builder.layer_thickness_um({'thickness': 100}) == pytest.approx(0.1)
    assert Builder.layer_thickness_um({'model': 'sheet', 'thickness': ''}) == 0
    with pytest.raises(BuildError, match=r'Set the thickness of layer 3 \(m3\), a 3D solid'):
        Builder.layer_thickness_um({'layer': 3, 'name': 'm3', 'thickness': ''})
    assert Builder.layer_solid({'thickness': 150})  # default model 'solid'
    assert not Builder.layer_solid({'model': 'sheet'})
    assert not Builder.layer_solid({'thickness': 0})


def test_layer_rows_keep_included_layers_with_metal():
    """Only layers ticked 'include' AND present in the GDS are imported; an
    included layer without metal is skipped with a warning."""
    model = default_model(layers=[layer_row(1), layer_row(2, name='m2'), layer_row(3, include=False)])
    b, logs = make_builder(model=model)
    assert [r['layer'] for r in b.layer_rows()] == [1]
    assert b.warnings == ['Layer 2 has no metal in the GDS - skipped.']
    assert logs == ['WARNING: Layer 2 has no metal in the GDS - skipped.']


def test_layer_rows_without_any_layer_is_an_error():
    """Nothing to import is a user error, reported before AEDT does anything."""
    b, _ = make_builder(model=default_model(layers=[layer_row(include=False)]))
    with pytest.raises(BuildError, match='No GDS layers'):
        b.layer_rows()


def test_chip_box_uses_the_first_chip_scaled_and_centered():
    """The chip outline (design units) in um, shifted by the GDS offset that
    centers the exported part on the origin; without chips: design bounds."""
    b, _ = make_builder(gds=default_gds(offset_um=[10.0, -20.0]))
    assert b.offset_um() == (10.0, -20.0)
    assert b.chip_box_um() == (-490.0, -520.0, 510.0, 480.0)
    b2, _ = make_builder(design={'units': 'um', 'bounds': [0, 0, 100, 50]})
    assert b2.chip_box_um() == (0, 0, 100, 50)
    b2.gds = None
    assert b2.offset_um() == (0.0, 0.0)


# ---------------------------------------------------------------- materials


def test_silicon_substrate_is_a_copy_of_library_silicon():
    """'silicon' -> cryo_silicon: duplicated from AEDT's library silicon (so
    it keeps every other property) with the permittivity / loss tangent
    from the settings, and optional properties overridden only when set."""
    app = FakeApp()
    b, _ = make_builder(model=default_model(substrate_permittivity=11.7, substrate_loss_tangent=1e-6,
                                            substrate_conductivity=0.5))
    assert b.substrate_material(app) == 'cryo_silicon'
    assert app.world.find('materials.duplicate_material')[0].args == ('silicon', 'cryo_silicon')
    mat = app.materials['cryo_silicon']
    assert (mat.permittivity, mat.dielectric_loss_tangent, mat.conductivity) == (11.7, 1e-6, 0.5)
    assert mat.mass_density is None  # not set: the library value stays


def test_a_blank_loss_tangent_is_the_presets_default():
    app = FakeApp()
    b, _ = make_builder(model=default_model(substrate_permittivity=None, substrate_loss_tangent=None))
    b.substrate_material(app)
    mat = app.materials['cryo_silicon']
    assert (mat.permittivity, mat.dielectric_loss_tangent) == (11.45, 1e-7)
    custom, _ = make_builder(model=default_model(substrate_material='custom', substrate_loss_tangent=None))
    custom.substrate_material(app)
    assert app.materials['substrate_custom'].dielectric_loss_tangent == 0.0


def test_existing_substrate_material_is_reused_and_updated():
    """A rebuild finds the material from last time: no duplicate, but the
    values are re-applied so edited settings take effect."""
    app = FakeApp()
    b, _ = make_builder()
    b.substrate_material(app)
    b.model['substrate_permittivity'] = 9.9
    b.substrate_material(app)
    assert len(app.world.find('materials.duplicate_material')) == 1
    assert app.materials['cryo_silicon'].permittivity == 9.9


def test_custom_or_unknown_substrate_is_a_fresh_material():
    """'custom' (or a preset missing from the library) is a new material
    named substrate_<key>; an explicit AEDT name wins."""
    app = FakeApp()
    b, _ = make_builder(model=default_model(substrate_material='custom', substrate_permittivity=None))
    assert b.substrate_material(app) == 'substrate_custom'
    assert app.materials['substrate_custom'].permittivity == 11.45  # default
    b.model.update(substrate_material='quartz')
    assert b.substrate_material(app) == 'substrate_quartz'
    b.model.update(substrate_aedt_material='my sapphire', substrate_material='sapphire')
    assert b.substrate_material(app) == 'my_sapphire'
    assert app.world.find('materials.duplicate_material')[-1].args == ('sapphire', 'my_sapphire')


def test_metal_materials():
    """Metal presets map to AEDT materials; one missing from the library is
    created with its conductivity; unknown keys fall back to PEC."""
    app = FakeApp()
    b, _ = make_builder()
    assert b.metal_material(app, 'pec') == 'pec'
    assert b.metal_material(app, 'aluminum') == 'aluminum'  # in the library: untouched
    assert b.metal_material(app, 'tantalum') == 'tantalum'
    assert app.materials['tantalum'].conductivity == 7.61e6
    assert b.metal_material(app, 'unobtainium') == 'pec'
    assert [c.args[0] for c in app.world.find('materials.add_material')] == ['tantalum']


# ---------------------------------------------------------------- substrate and box


def test_substrate_below_the_chip_surface_and_vacuum_box_around_it():
    """Substrate from z = -t to 0 under the chip outline; the vacuum box adds
    the x/y margins and the vacuum below / above, and the substrate is
    subtracted from it (keeping the substrate) so the model is valid in
    HFSS, Q3D and Maxwell alike. box_bounds are in mm (face centers are
    compared against them later)."""
    app = FakeApp()
    b, _ = make_builder(model=default_model(margin_x=100, margin_y=50))
    geo = b.draw_substrate_and_box(app, with_box=True)
    sub, box = app.world.find('modeler.create_box')
    assert _approx(sub.args[0], [-0.5, -0.5, -0.5]) and _approx(sub.args[1], [1, 1, 0.5])
    assert sub['name'] == 'substrate' and sub['material'] == 'cryo_silicon'
    assert _approx(box.args[0], [-0.6, -0.55, -1.0]) and _approx(box.args[1], [1.2, 1.1, 2.0])
    assert box['name'] == 'vacuum_box' and box['material'] == 'vacuum'
    (cut,) = app.world.find('modeler.subtract')
    assert cut.args == ('vacuum_box', ['substrate']) and cut['keep_originals'] is True
    assert geo == {'substrate': 'substrate', 'vacuum_box': 'vacuum_box',
                   'box_bounds': pytest.approx([-0.6, -0.55, -1.0, 0.6, 0.55, 1.0])}


def test_margin_xy_applies_to_both_axes_when_margin_x_and_y_are_absent():
    """With only margin_xy given (no margin_x / margin_y), it applies to both axes."""
    app = FakeApp()
    b, _ = make_builder(model=default_model(margin_x=None, margin_y=None, margin_xy=200))
    geo = b.draw_substrate_and_box(app, with_box=True)
    assert geo['box_bounds'][:2] == pytest.approx([-0.7, -0.7])


def test_substrate_only_without_box():
    """with_box=False: just the substrate, no vacuum box or subtract."""
    app = FakeApp()
    b, _ = make_builder()
    assert b.draw_substrate_and_box(app, with_box=False) == {'substrate': 'substrate'}
    assert len(app.world.find('modeler.create_box')) == 1 and not app.world.find('modeler.subtract')


# ---------------------------------------------------------------- GDS import


def test_import_layer_renames_new_objects_by_prefix():
    """Each layer's GDS import (in um, at its elevation / thickness) yields
    new objects, renamed <prefix>_1, _2 ... in sorted order."""
    app = FakeApp(world_with_metal())
    b, _ = make_builder()
    names = b.import_layer(app, 1, 0.0, 0.2, 'metal')
    assert names == ['metal_1', 'metal_2']
    (imp,) = app.world.find('import_gds_3d')
    assert imp.args == (GDS, {1: (0.0, 0.2)}) and imp['units'] == 'um' and imp['import_method'] == 1
    assert app.world.objects['metal_1'].bounding_box[2:6:3] == [0.0, pytest.approx(0.0002)]


def test_import_layer_reunites_fragments_into_connected_bodies():
    """GDS can split one conductor into touching fragments (vertex limit,
    hole cuts): the layer is united and separated again, so fragments
    rejoin while separate conductors stay separate."""
    left, right = (0, 0, 10, 10), (10, 0, 20, 10)  # touching: one body
    world = world_with_metal(rects=[left, right, (100, 100, 110, 110)])
    app = FakeApp(world)
    b, _ = make_builder()
    names = b.import_layer(app, 1, 0.0, 0.2, 'm')
    assert app.world.names().count('modeler.unite') == 1
    assert app.world.names().count('modeler.separate_bodies') == 1
    assert len(names) == 2
    boxes = sorted(ab._bbox_um(app.modeler[n])[:2] + ab._bbox_um(app.modeler[n])[3:5] for n in names)
    assert _approx(boxes[0], [0, 0, 20, 10], 1e-6) and _approx(boxes[1], [100, 100, 110, 110], 1e-6)


def test_import_layer_errors():
    """An import that creates nothing, or a separate that returns nothing,
    stops the build with a clear message instead of an empty model."""
    b, _ = make_builder()
    with pytest.raises(BuildError, match='layer 1 produced no objects'):
        b.import_layer(FakeApp(), 1, 0, 0.2, 'm')
    app = FakeApp(world_with_metal())
    app.modeler.separate_as = []
    with pytest.raises(BuildError, match='Could not separate'):
        b.import_layer(app, 1, 0, 0.2, 'm')


def test_match_body_by_closest_bounding_box():
    """An imported object is tied to the GDS body on its layer with the
    closest bounding box, within 1% of its size (else: none). Layer keys
    may be ints or strings (the GDS summary after a JSON round trip)."""
    app = FakeApp()
    b, _ = make_builder()
    app.world.add_object('pad', [v / 1000 for v in (PAD[0], PAD[1], 0, PAD[2], PAD[3], 0.2)])
    assert b.match_body(app, 'pad', 1)['components'] == ['Q1']
    b.gds['bodies'] = {'1': b.gds['bodies'][1]}
    assert b.match_body(app, 'pad', 1)['components'] == ['Q1']
    app.world.add_object('odd', [0.9, 0.9, 0, 1.0, 1.0, 0])
    assert b.match_body(app, 'odd', 1) is None
    assert b.match_body(app, 'pad', 7) is None


def test_import_metal_solid_layer():
    """Solid layer: imported with its thickness, each object matched to its
    GDS body (obj_body, with the layer) and given the metal material."""
    app = FakeApp(world_with_metal())
    b, logs = make_builder()
    metal = b.import_metal(app, 'hfss')
    assert metal == {'metal': ['metal_1', 'metal_2']}
    assert app.world.find('import_gds_3d')[0].args[1] == {1: (0.0, 0.15)}
    assert b.obj_body['metal_1']['components'] == ['Q1'] and b.obj_body['metal_1']['layer'] == 1
    assert b.obj_body['metal_2']['is_ground']
    assert [c.args for c in app.world.find('set_material')] == [('metal_1', 'pec'), ('metal_2', 'pec')]
    assert '  layer 1: 2 solid(s) as metal_*, pec, 150 nm thick, 1 ground body(ies)' in logs
    assert b.ground_objects(metal) == ['metal_2']


def test_import_metal_sheet_layer_and_unmatched_object():
    """Sheet layer: imported 0 thick and made a PEC boundary (HFSS); an
    object without a GDS body is kept but warned about (treated as signal)."""
    world = world_with_metal(rects=[PAD, GROUND, (300, 450, 310, 460)])
    app = FakeApp(world)
    b, _ = make_builder(model=default_model(layers=[layer_row(model='sheet', name='top')]))
    metal = b.import_metal(app, 'hfss')
    assert app.world.find('import_gds_3d')[0].args[1] == {1: (0.0, 0.0)}
    assert metal == {'top': ['top_1', 'top_2', 'top_3']}
    assert b.warnings == ['top_3: no matching GDS body - treated as a signal conductor.']
    (pe,) = app.world.find('assign_perfect_e')
    assert pe.args[0] == ['top_1', 'top_2', 'top_3'] and pe['name'] == 'PerfE_top'


def test_import_metal_prefix_defaults_to_layer_number():
    """An unnamed layer's objects are metal_L<layer>_<n>."""
    app = FakeApp(world_with_metal())
    row = layer_row()
    row['name'] = ''
    b, _ = make_builder(model=default_model(layers=[row]))
    assert list(b.import_metal(app, 'hfss')) == ['metal_L1']


# ---------------------------------------------------------------- conductors


def _conductor(tool, **row):
    app = FakeApp()
    b, _ = make_builder()
    b.make_conductor(app, tool, layer_row(**row), ['a', 'b'], 'm')
    return app, b


def test_solid_conductors_get_the_material():
    """Solid metal is a 3D body of the metal material (any tool)."""
    app = FakeApp()
    b, _ = make_builder()
    app.world.add_object('a', [0] * 6)
    b.make_conductor(app, 'q3d', layer_row(material='copper'), ['a'], 'm')
    assert app.modeler['a'].material_name == 'copper'


def test_hfss_sheets_are_perfect_e_or_finite_conductivity():
    """HFSS 2D sheets: a PerfE boundary for PEC, else a finite-conductivity
    boundary with the metal material."""
    app, _ = _conductor('hfss', model='sheet')
    assert app.world.find('assign_perfect_e')[0]['name'] == 'PerfE_m'
    app, _ = _conductor('hfss', model='sheet', material='copper')
    (fc,) = app.world.find('assign_finite_conductivity')
    assert fc.args[0] == ['a', 'b'] and fc['material'] == 'copper' and fc['name'] == 'FiniteCond_m'


def test_q3d_sheets_are_thin_conductors():
    """Q3D 2D sheets: thin conductors, which need a thickness (a 0 nm sheet
    gets 1 nm) and a real material (PEC -> copper)."""
    app, _ = _conductor('q3d', thickness=0)
    (tc,) = app.world.find('assign_thin_conductor')
    assert tc['thickness'] == '1nm' and tc['material'] == 'copper' and tc['name'] == 'Thin_m'
    app, _ = _conductor('q3d', model='sheet', thickness=100, material='aluminum')
    (tc,) = app.world.find('assign_thin_conductor')
    assert tc['thickness'] == '100nm' and tc['material'] == 'aluminum'


def test_maxwell_sheets_are_geometry_only_with_a_warning():
    """Maxwell has no sheet conductor: the sheet stays geometry and the user
    is told to model it as a solid."""
    app, b = _conductor('maxwell', model='sheet')
    assert not app.world.calls
    assert 'Maxwell does not treat 2D sheets as conductors' in b.warnings[0]


def test_make_conductor_without_objects_does_nothing():
    app = FakeApp()
    b, _ = make_builder()
    b.make_conductor(app, 'hfss', layer_row(model='sheet'), [], 'm')
    assert not app.world.calls


# ---------------------------------------------------------------- box boundaries


def test_radiation_only_on_the_outer_faces_of_the_vacuum_box():
    """After the substrate is subtracted, the box also has inner faces (the
    substrate interface); the radiation boundary goes on the six outer
    faces only, found by their centers lying on the box bounds."""
    app = FakeApp()
    b, _ = make_builder()
    geo = b.draw_substrate_and_box(app, with_box=True)
    box = app.modeler['vacuum_box']
    outer = [f.id for f in box.faces]
    app.world.add_face('vacuum_box', [], center=[0, 0, 0], area=1.0)  # substrate top, inside the box
    b.radiation_on_box(app, geo)
    (rad,) = app.world.find('assign_radiation_boundary_to_faces')
    assert rad.args[0] == outer and rad['name'] == 'Rad_box'


def test_q3d_box_wall_is_a_hollow_pec_shell():
    """Q3D's optional grounded wall: a 10 um PEC shell around the vacuum box
    (outer box minus the box volume, the cutter consumed), history purged so
    the cutter does not linger in the model tree."""
    app = FakeApp()
    b, logs = make_builder()
    geo = {'box_bounds': [-1, -1, -1, 1, 1, 1], 'vacuum_box': 'vacuum_box'}
    assert b.q3d_box_wall(app, geo) == 'box_wall'
    outer, inner = app.world.find('modeler.create_box')
    assert outer.args == ([-1.01, -1.01, -1.01], [2.02, 2.02, 2.02]) and outer['material'] == 'pec'
    assert inner.args == ([-1, -1, -1], [2, 2, 2]) and inner['name'] == 'box_wall_cut'
    (cut,) = app.world.find('modeler.subtract')
    assert cut.args == ('box_wall', ['box_wall_cut']) and cut['keep_originals'] is False
    assert 'box_wall_cut' not in app.modeler.object_names
    assert app.world.find('modeler.purge_history')[0].args == (['box_wall'],)


def test_q3d_box_wall_survives_a_failing_purge_history():
    """purge_history is cosmetic: an error there must not fail the build."""
    app = FakeApp()

    def boom(names):
        raise RuntimeError('no')

    app.modeler.purge_history = boom
    b, _ = make_builder()
    assert b.q3d_box_wall(app, {'box_bounds': [0, 0, 0, 1, 1, 1], 'vacuum_box': 'vacuum_box'}) == 'box_wall'


def test_world_is_isolated():
    """Sanity check of the fake: each FakeApp() without a World gets its own."""
    assert FakeApp().world is not FakeApp().world and isinstance(FakeApp().world, World)
