"""The order in which each design is built (build_eigenmode / _drivenmodal /
_q3d / _maxwell) - against the fake AEDT in fake_aedt.py.

The order is not cosmetic. Pinned here:
  substrate + box -> metal import -> radiation (if set) -> metal_mesh ->
  gap_mesh -> import_junctions -> mesh -> ports -> port_post_processing ->
  setup -> sweeps -> save.
* Junctions and ports come after the mesh cuts: AEDT pins an integration
  line's end points to the vertices under them, and the ground-band
  subtract / gap fills / imprints replace those vertices - the line then
  jumps to the origin.
* Ports come after the radiation boundary: a wave port on a box face must
  override the radiation boundary there, not the other way round.
* port_post_processing comes after every port exists (turning "Include
  Port Post Processing Effects" on earlier does not stick) and before the
  setup.
"""
import pytest
import shapely.geometry as sg
from fake_aedt import GDS, default_gds, design_settings, install, make_builder, world_with_metal

JJ = {'key': 'jj/J1', 'row_key': 'J1', 'component': 'jj', 'element': 'J1', 'layer': 1, 'center_um': [0, 0],
      'line_um': [[-5, 0], [5, 0]]}

STEPS = ('draw_substrate_and_box', 'import_metal', 'radiation_on_box', 'q3d_box_wall', 'metal_mesh', 'gap_mesh',
         'import_junctions', 'mesh', 'add_ports', 'add_design_ports', 'port_post_processing', 'driven_sweeps',
         'assign_nets', 'excitations', 'write_circuit_hints', 'solve')
AEDT = ('create_setup', 'create_linear_count_sweep', 'save_project')


def _full(monkeypatch, tmp_path, key, **s):
    """A builder for design `key` with everything that has an order: ground
    bands, a gap fill, a junction, and (driven) a wave port. Builder steps
    are logged into the fake's call log as 'builder.<step>'."""
    world = install(monkeypatch, world_with_metal())
    b, logs = make_builder(tmp_path, settings={key: design_settings(key, **s)},
                           gds=default_gds(junctions=[JJ], junction_layer=14))
    b.model['junctions'] = [{'key': 'J1', 'lj': '10nH', 'cj': '0fF', 'rj': ''}]
    world.gds[(GDS, 14)] = [(-5, -5, 5, 5)]
    b.bands, b.band_layers = {1: [{'polygon': sg.box(20, -10, 40, 10), 'mesh_um': 2}]}, {1: 101}
    b.paths['band_gds'] = 'bands.gds'
    world.gds[('bands.gds', 101)] = [(20, -10, 40, 10)]
    b.gaps, b.gap_layers = {1: [{'polygon': sg.box(-20, -10, 20, 10), 'mesh_um': 1}]}, {1: 102}
    b.paths['gap_gds'] = 'gaps.gds'
    world.gds[('gaps.gds', 102)] = [(-20, -30, 20, -10)]
    for name in STEPS:
        orig = getattr(b, name)

        def spy(*a, _orig=orig, _name=name, **k):
            world.log(f'builder.{_name}')
            return _orig(*a, **k)

        setattr(b, name, spy)
    return world, b, logs


def _steps(world):
    return [n.removeprefix('builder.') for n in world.names() if n.startswith('builder.') or n in AEDT]


def _wave_port():
    return {'name': 'W1', 'kind': 'wave', 'layer': 1, 'impedance_ohm': 50, 'deembed': False, 'renormalize': True,
            'center': [-0.5, 0.0], 'normal': [1, 0], 'width_um': 200, 'height_um': 400,
            'line': [[-0.5, 0.005], [-0.5, 0.011]], 'error': None}


# ---------------------------------------------------------------- eigenmode


def test_eigenmode_build_order(monkeypatch, tmp_path):
    """Eigenmode: geometry, radiation box, mesh cuts, then junctions as
    lumped RLC and the Model-tab meshes, then the setup and a save."""
    world, b, _ = _full(monkeypatch, tmp_path, 'eigenmode', box_boundary='radiation')
    b.build_eigenmode('proj')
    assert _steps(world) == ['draw_substrate_and_box', 'import_metal', 'radiation_on_box', 'metal_mesh',
                             'gap_mesh', 'import_junctions', 'mesh', 'create_setup', 'save_project']
    assert world.names()[0] == 'modeler.model_units' and world.calls[0].args == ('mm',)


def test_eigenmode_without_radiation_has_no_radiation_step(monkeypatch, tmp_path):
    """box_boundary other than 'radiation': the box's outer faces keep
    HFSS's default (perfect E)."""
    world, b, _ = _full(monkeypatch, tmp_path, 'eigenmode')
    b.build_eigenmode('proj')
    assert 'radiation_on_box' not in _steps(world)
    assert not world.find('assign_radiation_boundary_to_faces')


def test_junction_lines_are_drawn_after_every_mesh_cut(monkeypatch, tmp_path):
    """The junction import and its RLC (integration line) come after the
    ground-band subtract and the gap-fill subtract, so the vertices the line
    is pinned to are never replaced afterwards."""
    world, b, _ = _full(monkeypatch, tmp_path, 'eigenmode')
    b.build_eigenmode('proj')
    last_cut = max(i for i, c in enumerate(world.calls) if c.name in ('modeler.subtract', 'modeler.imprint'))
    jj_import = world.index('import_gds_3d', lambda c: 14 in c.args[1])
    assert last_cut < jj_import < world.index('assign_lumped_rlc_to_sheet')


# ---------------------------------------------------------------- driven modal


def test_drivenmodal_build_order(monkeypatch, tmp_path):
    """Driven modal: as eigenmode, then settings ports, drawn ports, port
    post-processing, the setup, the sweeps and a save."""
    world, b, _ = _full(monkeypatch, tmp_path, 'drivenmodal', box_boundary='radiation', junction_mode='port')
    b.design['ports'] = [_wave_port()]
    b.build_drivenmodal('proj')
    assert _steps(world) == ['draw_substrate_and_box', 'import_metal', 'radiation_on_box', 'metal_mesh',
                             'gap_mesh', 'import_junctions', 'mesh', 'add_ports', 'add_design_ports',
                             'port_post_processing', 'create_setup', 'driven_sweeps', 'create_linear_count_sweep',
                             'save_project']


def test_ports_come_after_the_radiation_boundary_and_the_cuts(monkeypatch, tmp_path):
    """A wave port on a box face overrides the radiation boundary there, so
    it is assigned after it; like junctions, ports follow the mesh cuts."""
    world, b, _ = _full(monkeypatch, tmp_path, 'drivenmodal', box_boundary='radiation', junction_mode='port')
    b.design['ports'] = [_wave_port()]
    b.build_drivenmodal('proj')
    rad = world.index('assign_radiation_boundary_to_faces')
    last_cut = max(i for i, c in enumerate(world.calls) if c.name == 'modeler.subtract')
    assert rad < world.index('wave_port') and last_cut < world.index('lumped_port')


def test_renormalization_waits_for_port_post_processing(monkeypatch, tmp_path):
    """Every port (junction ports and drawn ports) is created with
    renormalize=False; Edit Sources comes after the last port, and the
    renormalizing props updates only after Edit Sources."""
    world, b, _ = _full(monkeypatch, tmp_path, 'drivenmodal', junction_mode='port')
    b.design['ports'] = [_wave_port()]
    b.build_drivenmodal('proj')
    ports = [c for c in world.calls if c.name in ('lumped_port', 'wave_port')]
    assert [p['name'] for p in ports] == ['JJport1', 'W1'] and all(p['renormalize'] is False for p in ports)
    edit = world.index('edit_sources')
    assert world.index('wave_port') < edit < world.index('create_setup')
    renorm = [i for i, c in enumerate(world.calls)
              if c.name == 'boundary.update' and c['props'].get('RenormalizeAllTerminals')]
    assert len(renorm) == 2 and min(renorm) > edit


# ---------------------------------------------------------------- Q3D, Maxwell


def test_q3d_build_order(monkeypatch, tmp_path):
    """Q3D: no junctions (capacitance model), optional PEC wall before the
    mesh rules, nets after the geometry is final, then the setup, a save
    and the LOM circuit hints."""
    world, b, logs = _full(monkeypatch, tmp_path, 'q3d', box_wall=True)
    b.build_q3d('proj')
    assert _steps(world) == ['draw_substrate_and_box', 'import_metal', 'q3d_box_wall', 'metal_mesh', 'gap_mesh',
                             'assign_nets', 'create_setup', 'save_project', 'write_circuit_hints']
    assert any('junctions and drawn junction wires are left out of Q3D' in line for line in logs)


def test_maxwell_build_order(monkeypatch, tmp_path):
    """Maxwell: geometry and metal only (no mesh rules, junctions or
    ports), the setup, excitations, save."""
    world, b, _ = _full(monkeypatch, tmp_path, 'maxwell')
    b.build_maxwell('proj')
    assert _steps(world) == ['draw_substrate_and_box', 'import_metal', 'create_setup', 'excitations',
                             'save_project']


@pytest.mark.parametrize('key, method, kind, solution', [
    ('eigenmode', 'build_eigenmode', 'Hfss', 'Eigenmode'),
    ('drivenmodal', 'build_drivenmodal', 'Hfss', 'Modal'),
    ('q3d', 'build_q3d', 'Q3d', None),
    ('maxwell', 'build_maxwell', 'Maxwell3d', 'Magnetostatic'),
])
def test_each_design_opens_its_app_in_the_project(monkeypatch, tmp_path, key, method, kind, solution):
    """Each build opens the right pyaedt app on the project with the tab's
    design name and solution type, and remembers it (last_app: build()
    takes the project from it when it created a new one)."""
    world, b, _ = _full(monkeypatch, tmp_path, key)
    getattr(b, method)('my_project')
    (app,) = world.apps
    assert (app.kind, app.project, app.design_name, app.solution_type) == (
        kind, 'my_project', design_settings(key)['design_name'], solution)
    assert b.last_app is app and app.modeler.model_units == 'mm'
