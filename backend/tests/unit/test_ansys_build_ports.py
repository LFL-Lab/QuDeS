"""ansys_build ports: settings lumped-port rows, ports drawn on the
design (lumped sheets and wave ports on the vacuum box), the wave-port local
mesh window, de-embedding, and port post-processing / renormalization -
against the fake AEDT in fake_aedt.py.

Key rule: every port is created with renormalize=False and renormalized
only in port_post_processing(), after "Include Port Post Processing Effects"
is on (renorm_later). Renormalizing while it is off makes AEDT warn once per
port, and switching it on before the ports exist does not stick.
"""
import pytest
from fake_aedt import FakeApp, default_model, layer_row, make_builder

from backend.services.ansys_build import BuildError

# Box of the default model with margin 0: x, y = +-0.5 mm, z = -1..+1 mm.
GEO = {'substrate': 'substrate', 'vacuum_box': 'vacuum_box', 'box_bounds': [-0.5, -0.5, -1.0, 0.5, 0.5, 1.0]}
ZTOP = 0.00015  # mm: top of the 150 nm metal
ZMID = 0.000075


def _builder(ports=(), **model):
    b, logs = make_builder(model=default_model(**model))
    b.design['ports'] = list(ports)
    return b, logs


def _wave(name='W1', center=(-0.5, 0.0), normal=(1, 0), **kw):
    """A wave port as services/ports.py leaves it (design units: mm)."""
    p = {'name': name, 'kind': 'wave', 'layer': 1, 'impedance_ohm': 50, 'deembed': False, 'deembed_um': 0,
         'renormalize': True, 'center': list(center), 'normal': list(normal), 'width_um': 200, 'height_um': 400,
         'line': [[-0.5, 0.005], [-0.5, 0.011]], 'mesh_um': None, 'mesh_window': None, 'error': None}
    p.update(kw)
    return p


def _lumped(name='L1', **kw):
    p = {'name': name, 'kind': 'lumped', 'layer': 1, 'impedance_ohm': 50, 'deembed': False, 'renormalize': True,
         'polygon': [[[0.0, -0.005], [0.006, -0.005], [0.006, 0.005], [0.0, 0.005], [0.0, -0.005]]],
         'line': [[0.0, 0.0], [0.006, 0.0]], 'error': None}
    p.update(kw)
    return p


# ---------------------------------------------------------------- settings rows


@pytest.mark.parametrize('direction, origin, sizes, end', [
    ('+x', [100, -5], [6, 10], [106, 0]),
    ('-x', [94, -5], [6, 10], [94, 0]),
    ('+y', [95, 0], [10, 6], [100, 6]),
    ('-y', [95, -6], [10, 6], [100, -6]),
])
def test_settings_lumped_port_rows(direction, origin, sizes, end):
    """Settings port rows (x, y in mm, width, gap in um): an XY sheet of
    gap x width starting at (x, y) in `direction`, integration line from
    (x, y) across the gap, at the metal top surface."""
    app = FakeApp()
    b, logs = _builder()
    row = {'x': 0.1, 'y': 0, 'width': 10, 'gap': 6, 'direction': direction, 'impedance': 25}
    assert b.add_ports(app, [row]) == ['Port1']
    (rect,) = app.world.find('modeler.create_rectangle')
    assert rect.args[0] == 'XY' and rect['name'] == 'Port1_sheet'
    assert rect.args[1] == pytest.approx([v / 1000 for v in origin] + [ZTOP])
    assert rect.args[2] == pytest.approx([v / 1000 for v in sizes])
    (lp,) = app.world.find('lumped_port')
    assert lp['integration_line'] == [pytest.approx([0.1, 0, ZTOP]), pytest.approx([end[0] / 1000, end[1] / 1000,
                                                                                    ZTOP])]
    assert lp['impedance'] == 25 and lp['renormalize'] is False
    assert [(p.name, z) for p, z in b._renorm] == [('Port1', 25)]
    assert '  1 lumped port(s)' in logs


def test_settings_rows_named_and_failing():
    """Row names are made safe; a port AEDT refuses stops the build."""
    app = FakeApp()
    b, _ = _builder()
    assert b.add_ports(app, [{'x': 0, 'y': 0, 'width': 10, 'gap': 6, 'name': 'in 1'}]) == ['in_1']
    assert b.add_ports(app, []) == []
    app.fail.add('lumped_port')
    with pytest.raises(BuildError, match='lumped port Port1'):
        b.add_ports(app, [{'x': 0, 'y': 0, 'width': 10, 'gap': 6}])


# ---------------------------------------------------------------- drawn: validation


def test_no_design_ports():
    b, _ = _builder()
    assert b.add_design_ports(FakeApp(), GEO) == []


def test_ports_with_errors_stop_the_build():
    """Ports that services/ports.py flagged (p['error']) are listed together
    and nothing is created: the user fixes them on the Simulate page."""
    app = FakeApp()
    b, _ = _builder([_wave(error='no CPW'), _lumped(), _lumped('L2', error='bad line')])
    with pytest.raises(BuildError, match=r'W1: no CPW \| L2: bad line'):
        b.add_design_ports(app, GEO)
    assert not app.world.calls


# ---------------------------------------------------------------- drawn: lumped


def test_drawn_lumped_port_is_a_covered_polyline_on_the_metal_top():
    """A drawn lumped port: its 4-corner polygon as a covered, closed
    polyline sheet at the top surface, the drawn line as integration line,
    de-embed as set, and renormalization queued (renorm_later)."""
    app = FakeApp()
    b, logs = _builder([_lumped(deembed=True, impedance_ohm=25)])
    assert b.add_design_ports(app, GEO) == ['L1']
    (pl,) = app.world.find('modeler.create_polyline')
    assert pl['cover_surface'] and pl['close_surface'] and pl['name'] == 'L1_sheet'
    assert len(pl.args[0]) == 4 and all(pt[2] == pytest.approx(ZTOP) for pt in pl.args[0])
    (lp,) = app.world.find('lumped_port')
    assert lp['integration_line'] == [pytest.approx([0, 0, ZTOP]), pytest.approx([0.006, 0, ZTOP])]
    assert lp['deembed'] is True and lp['renormalize'] is False and lp['impedance'] == 25
    assert [(p.name, z) for p, z in b._renorm] == [('L1', 25.0)]
    assert logs[-1] == '  lumped port L1: 25 ohm (renormalized), de-embedded'


def test_port_not_renormalized_when_off():
    app = FakeApp()
    b, _ = _builder([_lumped(renormalize=False)])
    b.add_design_ports(app, GEO)
    assert b._renorm == []


def test_failed_drawn_port_is_an_error():
    app = FakeApp()
    app.fail.add('wave_port')
    b, _ = _builder([_wave()])
    with pytest.raises(BuildError, match='Could not create wave port W1'):
        b.add_design_ports(app, GEO)


# ---------------------------------------------------------------- drawn: wave


def test_wave_port_on_the_left_box_face():
    """A wave port facing +x stands on the box's x-min face, in the y-z
    plane: width across y, height across z centered on the metal's
    mid-height (clipped to the box), one mode, renormalize=False."""
    app = FakeApp()
    b, logs = _builder([_wave()])
    b.add_design_ports(app, GEO)
    (rect,) = app.world.find('modeler.create_rectangle')
    assert rect.args[0] == 'YZ' and rect['name'] == 'W1_sheet'
    assert rect.args[1] == pytest.approx([-0.5, -0.1, ZMID - 0.2])
    assert rect.args[2] == pytest.approx([0.2, 0.4])
    (wp,) = app.world.find('wave_port')
    assert wp['assignment'] == 'W1_sheet' and wp['modes'] == 1 and wp['renormalize'] is False
    assert wp['integration_line'] == [pytest.approx([-0.5, 0.005, ZMID]), pytest.approx([-0.5, 0.011, ZMID])]
    assert wp['deembed'] == 0
    assert logs[-1] == '  wave port W1: 50 ohm (renormalized), 200 x 400 um'


def test_wave_port_height_is_clipped_to_the_box():
    """A port taller than the box is cut at the box's z range."""
    app = FakeApp()
    b, _ = _builder([_wave(height_um=5000)])
    b.add_design_ports(app, GEO)
    (rect,) = app.world.find('modeler.create_rectangle')
    assert rect.args[1][2] == pytest.approx(-1.0) and rect.args[2][1] == pytest.approx(2.0)


def test_wave_port_from_a_bottom_z():
    """With a bottom z the port starts there and is `height` tall: -430 um starts it at the bottom of a 430 um
    substrate (z = 0 the substrate's top), reaching up past the metal."""
    app = FakeApp()
    b, logs = _builder([_wave(height_um=500, z0_um=-430)])
    b.add_design_ports(app, GEO)
    (rect,) = app.world.find('modeler.create_rectangle')
    assert rect.args[1] == pytest.approx([-0.5, -0.1, -0.43]) and rect.args[2] == pytest.approx([0.2, 0.5])
    assert logs[-1] == '  wave port W1: 50 ohm (renormalized), 200 x 500 um, from z = -430 um'


def test_wave_port_from_a_bottom_z_must_reach_its_metal():
    app = FakeApp()
    b, _ = _builder([_wave(height_um=100, z0_um=-430)])  # -430..-330 um: under the metal at 0
    with pytest.raises(BuildError, match='misses its metal'):
        b.add_design_ports(app, GEO)


@pytest.mark.parametrize('center, normal, face_xy', [
    ((0.5, 0.0), (-1, 0), 0.5),  # right face
    ((0.0, -0.5), (0, 1), -0.5),  # bottom face (y-min)
    ((0.0, 0.5), (0, -1), 0.5),  # top face (y-max)
])
def test_wave_port_other_faces(center, normal, face_xy):
    """x-facing ports sit in a y-z plane, y-facing ones in a z-x plane
    (pyaedt ZX sizes are (dz, dx))."""
    app = FakeApp()
    b, _ = _builder([_wave(center=center, normal=normal, line=None)])
    b.add_design_ports(app, GEO)
    (rect,) = app.world.find('modeler.create_rectangle')
    if normal[1] == 0:
        assert rect.args[0] == 'YZ' and rect.args[1][0] == pytest.approx(face_xy)
    else:
        assert rect.args[0] == 'ZX' and rect.args[1][1] == pytest.approx(face_xy)
        assert rect.args[1][0] == pytest.approx(-0.1) and rect.args[2] == pytest.approx([0.4, 0.2])
    assert app.world.find('wave_port')[0]['integration_line'] is None  # no line: AEDT's default


def test_wave_port_inside_the_box_asks_for_margin_zero():
    """A wave port must lie on the box face: with an x margin the box ends
    beyond the chip edge and the port would float inside it - error, with
    the fix (margin in x = 0)."""
    app = FakeApp()
    b, _ = _builder([_wave()])
    geo = {**GEO, 'box_bounds': [-0.55, -0.5, -1.0, 0.55, 0.5, 1.0]}
    with pytest.raises(BuildError, match=r'50 um inside the vacuum box: set the Model tab.s margin in x to 0'):
        b.add_design_ports(app, geo)
    b2, _ = _builder([_wave(center=(0, -0.5), normal=(0, 1))])
    with pytest.raises(BuildError, match='margin in y'):
        b2.add_design_ports(app, {**GEO, 'box_bounds': [-0.5, -0.6, -1.0, 0.5, 0.6, 1.0]})


def test_deembed_at_zero_is_switched_on_through_props():
    """De-embedding on at 0 um: pyaedt only enables it for a non-zero
    distance, so the port's props get DoDeembed / DeembedDist '0mm'."""
    app = FakeApp()
    b, logs = _builder([_wave(deembed=True, deembed_um=0)])
    b.add_design_ports(app, GEO)
    assert app.world.find('wave_port')[0]['deembed'] == 0
    (upd,) = app.world.find('boundary.update')
    assert upd['props']['DoDeembed'] is True and upd['props']['DeembedDist'] == '0mm'
    assert ', de-embedded 0 um' in logs[-1]


def test_deembed_distance_is_passed_in_mm():
    app = FakeApp()
    b, _ = _builder([_wave(deembed=True, deembed_um=20)])
    b.add_design_ports(app, GEO)
    assert app.world.find('wave_port')[0]['deembed'] == pytest.approx(0.02)
    assert not app.world.find('boundary.update')


def test_deembed_distance_ignored_when_deembed_off():
    app = FakeApp()
    b, _ = _builder([_wave(deembed=False, deembed_um=20)])
    b.add_design_ports(app, GEO)
    assert app.world.find('wave_port')[0]['deembed'] == 0


# ---------------------------------------------------------------- wave: mesh window


WINDOW = [[-0.5, 0.017], [-0.5, -0.017]]  # +-17 um around the CPW, along the face


def _split_sheet(app, inner_center_um, inner_area=1.0, outer_area=10.0):
    """imprint hook: the sheet ends up with the window face and the frame
    around it (whose center is also mid-sheet, hence the area rule)."""
    def hook(targets, tools):
        sheet = app.modeler[targets[0]]
        sheet.faces = []
        c = [v / 1000 for v in inner_center_um]
        app.world.add_face(sheet.name, [], center=c, area=inner_area)
        app.world.add_face(sheet.name, [], center=c, area=outer_area)
    app.modeler.imprint_hook = hook


def test_wave_port_mesh_window_imprints_a_fine_rectangle():
    """With a mesh window, a rectangle around the CPW (window along the
    face; metal thickness +- mesh_below / mesh_above in z) is imprinted on
    the port sheet, and only the face inside it - the smallest such face,
    since the surrounding frame shares its center - gets the length mesh."""
    app = FakeApp()
    b, logs = _builder([_wave(mesh_um=3, mesh_window=WINDOW, mesh_above_um=2, mesh_below_um=2)])
    _split_sheet(app, (-500, 0, 0.075))
    b.add_design_ports(app, GEO)
    fine = app.world.find('modeler.create_rectangle')[1]
    assert fine['name'] == 'W1_fine' and fine.args[0] == 'YZ'
    assert fine.args[1] == pytest.approx([-0.5, -0.017, -0.002])
    assert fine.args[2] == pytest.approx([0.034, 0.00415])
    (imp,) = app.world.find('modeler.imprint')
    assert imp.args == (['W1_sheet'], ['W1_fine']) and imp['keep_originals'] is False
    assert not app.world.find('modeler.delete')  # the imprint consumed the tool
    inner = min(app.modeler['W1_sheet'].faces, key=lambda f: f.area)
    mesh = app.world.meshes()['mesh_W1']
    assert mesh.args[0] == [inner.id] and mesh['maximum_length'] == '3um' and mesh['inside_selection'] is False
    assert logs[-1].endswith(', mesh 3 um (CPW window only)')
    # Mesh after the port exists: the port is created first.
    assert app.world.index('wave_port') < app.world.index('mesh.assign_length_mesh')


def test_leftover_mesh_window_tool_is_deleted():
    app = FakeApp()
    app.modeler.imprint_consumes_tools = False
    b, _ = _builder([_wave(mesh_um=3, mesh_window=WINDOW)])
    _split_sheet(app, (-500, 0, 0.075))
    b.add_design_ports(app, GEO)
    assert app.world.find('modeler.delete')[0].args == (['W1_fine'],)


def test_failed_imprint_meshes_the_whole_port_with_a_warning():
    """If the imprint does not split the sheet (one face), the port's mesh
    goes on the whole sheet, and the user is told."""
    app = FakeApp()
    b, logs = _builder([_wave(mesh_um=3, mesh_window=WINDOW)])
    b.add_design_ports(app, GEO)
    assert b.warnings == ['Wave port W1: could not imprint its mesh window - meshing the whole port.']
    assert app.world.meshes()['mesh_W1'].args[0] == ['W1_sheet']
    assert not logs[-1].endswith('(CPW window only)')


def test_window_face_outside_the_window_is_not_used():
    """Faces are picked by their center lying inside the window: split
    faces that are both outside fall back to the whole sheet."""
    app = FakeApp()
    b, _ = _builder([_wave(mesh_um=3, mesh_window=WINDOW)])
    _split_sheet(app, (-500, 150, 0.075))  # y = 150 um: outside +-17 um
    b.add_design_ports(app, GEO)
    assert app.world.meshes()['mesh_W1'].args[0] == ['W1_sheet']
    assert b.warnings


def test_mesh_without_window_or_empty_window():
    """mesh_um without a window: the whole sheet, no imprint. A degenerate
    (zero-width) window is skipped the same way, without a warning."""
    app = FakeApp()
    b, _ = _builder([_wave(mesh_um=3), _wave('W2', center=(0.5, 0), normal=(-1, 0), line=None,
                                              mesh_um=2, mesh_window=[[0.5, 0.01], [0.5, 0.01]])])
    b.add_design_ports(app, GEO)
    assert not app.world.find('modeler.imprint')
    assert app.world.meshes()['mesh_W1'].args[0] == ['W1_sheet']
    assert app.world.meshes()['mesh_W2'].args[0] == ['W2_sheet']
    assert not b.warnings


def test_mesh_window_on_a_sheet_layer_uses_zero_thickness():
    """On a 2D sheet layer the window's z range is just mesh_below..above
    around the sheet plane."""
    app = FakeApp()
    b, _ = _builder([_wave(mesh_um=3, mesh_window=WINDOW, mesh_above_um=2, mesh_below_um=1)],
                    layers=[layer_row(model='sheet')])
    b.add_design_ports(app, GEO)
    fine = app.world.find('modeler.create_rectangle')[1]
    assert fine.args[1][2] == pytest.approx(-0.001) and fine.args[2][1] == pytest.approx(0.003)


# ---------------------------------------------------------------- post-processing


def test_port_post_processing_turns_on_effects_then_renormalizes():
    """Edit Sources with include_port_post_processing=True (1 W on the
    first excitation, 0 W on the rest - HFSS's default), THEN every queued
    port gets RenormalizeAllTerminals and each mode's RenormImp, with
    auto_update off while editing; the queue is emptied."""
    app = FakeApp()
    b, logs = _builder([_lumped('P1', impedance_ohm=25), _wave('P2')])
    b.add_design_ports(app, GEO)
    n = len(app.world.calls)
    b.port_post_processing(app)
    calls = app.world.calls[n:]
    assert calls[0].name == 'edit_sources'
    assert calls[0].args[0] == {'P1:1': ('1W', '0deg'), 'P2:1': ('0W', '0deg')}
    assert calls[0]['include_port_post_processing'] is True
    ups = [c for c in calls if c.name == 'boundary.update']
    assert [u.args[0] for u in ups] == ['P1', 'P2']
    assert ups[0]['props']['RenormalizeAllTerminals'] is True
    assert ups[0]['props']['Modes']['Mode1']['RenormImp'] == '25ohm'
    assert ups[1]['props']['Modes']['Mode1']['RenormImp'] == '50ohm'
    assert all(p.auto_update for p in app.ports)
    assert b._renorm == []
    assert '  port post-processing effects on (2 excitation(s))' in logs
    assert '  2 port(s) renormalized' in logs


def test_every_mode_of_a_multimode_port_is_renormalized():
    app = FakeApp()
    b, _ = _builder()
    port = app.wave_port(name='W', modes=2)
    b.renorm_later(port, 30)
    b.port_post_processing(app)
    assert [m['RenormImp'] for m in port.props['Modes'].values()] == ['30ohm', '30ohm']


def test_port_post_processing_without_excitations_does_nothing():
    """No excitations (e.g. an eigenmode-like design): no Edit Sources."""
    app = FakeApp()
    b, _ = _builder()
    b.port_post_processing(app)
    assert not app.world.calls


def test_excitation_names_error_is_treated_as_none():
    """pyaedt raising while listing excitations is not fatal: nothing is edited, and the build warns that the queued
    ports were not renormalized."""
    app = FakeApp()
    b, _ = _builder()
    b.renorm_later(app.lumped_port(name='P'), 50)
    app.excitation_names = RuntimeError('busy')
    b.port_post_processing(app)
    assert not app.world.find('edit_sources') and not app.world.find('boundary.update')
    assert b.warnings == ['1 port(s) were not renormalized: AEDT did not list the excitations. '
                          'Renormalize them by hand in Edit Sources.']
    assert b._renorm == []


def test_failed_edit_sources_warns_but_still_renormalizes():
    app = FakeApp()
    app.fail.add('edit_sources')
    b, _ = _builder()
    b.renorm_later(app.lumped_port(name='P'), 50)
    b.port_post_processing(app)
    assert b.warnings == ['Could not turn on "Include Port Post Processing Effects" (Edit Sources).']
    assert app.world.find('boundary.update')[0]['props']['RenormalizeAllTerminals'] is True


def test_renorm_later_ignores_failed_ports():
    b, _ = _builder()
    b.renorm_later(None, 50)
    b.renorm_later(False, 50)
    assert b._renorm == []


def test_terminal_wave_port_logs_its_reference_conductors(monkeypatch):
    """Driven Terminal: the wave port's reference conductors (the ground its face cuts) are named in the build log -
    AEDT's GUI does not list them (Auto Assign Terminals shows a new suggestion, not the assignment)."""
    app = FakeApp()
    b, logs = _builder([_wave()])
    b.driven_key = 'driventerminal'
    monkeypatch.setattr(b, 'wave_reference', lambda axis, face, what: ['metal_L1_1', 'metal_L1_3'])
    b.add_design_ports(app, GEO)
    (wp,) = app.world.find('wave_port')
    assert wp['reference'] == ['metal_L1_1', 'metal_L1_3']
    assert logs[-1] == '  wave port W1: 50 ohm (renormalized), 200 x 400 um, reference metal_L1_1, metal_L1_3'
