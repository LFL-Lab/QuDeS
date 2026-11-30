"""How the builder meshes a port (ansys_build.add_design_ports), given the mesh fields
port_mesh.apply_to_ports() derives from the Fine mesh rules (see test_port_mesh.py):

  mesh_on     a rule exists for the port -> a length mesh named mesh_<port> on its sheet
              (a wave port with a CPW window: only on the imprinted window face).
              No rule -> no mesh operation at all, so Ansys meshes the port naturally.
  mesh_um     the rule's length; without one nothing is meshed even when mesh_on is set.
A port dict without a mesh_on key: wave on, lumped off.
"""
import pytest
from fake_aedt import FakeApp

# Shared with the other port tests.
import test_ansys_build_ports as bp


# ---------------------------------------------------------------- building in AEDT


def test_lumped_port_mesh_on_assigns_a_length_mesh_on_its_sheet():
    app = FakeApp()
    b, logs = bp._builder([bp._lumped(mesh_on=True, mesh_um=4)])
    b.add_design_ports(app, bp.GEO)
    mesh = app.world.meshes()['mesh_L1']
    assert mesh.args[0] == ['L1_sheet'] and mesh['maximum_length'] == '4um' and mesh['inside_selection'] is False
    assert logs[-1].endswith(', mesh 4 um')
    assert app.world.index('lumped_port') < app.world.index('mesh.assign_length_mesh')  # after the port exists


def test_lumped_port_mesh_off_or_unset_adds_no_mesh_operation():
    app = FakeApp()
    b, logs = bp._builder([bp._lumped(mesh_on=False, mesh_um=4), bp._lumped('L2', mesh_um=4)])  # off; and without mesh_on
    b.add_design_ports(app, bp.GEO)
    assert not app.world.find('mesh.assign_length_mesh')
    assert 'mesh' not in logs[-1] and 'mesh' not in logs[-2]


def test_lumped_port_without_a_length_is_not_meshed_even_when_on():
    app = FakeApp()
    b, _ = bp._builder([bp._lumped(mesh_on=True, mesh_um=None)])
    b.add_design_ports(app, bp.GEO)
    assert not app.world.find('mesh.assign_length_mesh')


def test_wave_port_mesh_off_adds_no_mesh_operation_and_no_window_imprint():
    """Off = natural meshing: no length mesh and no CPW-window rectangle either."""
    app = FakeApp()
    b, logs = bp._builder([bp._wave(mesh_on=False, mesh_um=3, mesh_window=bp.WINDOW)])
    b.add_design_ports(app, bp.GEO)
    assert not app.world.find('mesh.assign_length_mesh')
    assert not app.world.find('modeler.imprint')
    assert len(app.world.find('modeler.create_rectangle')) == 1  # just the port sheet, no *_fine tool
    assert 'mesh' not in logs[-1]


def test_wave_port_without_the_switch_is_meshed():
    """Ports built from data without mesh_on: wave ports are meshed."""
    app = FakeApp()
    b, logs = bp._builder([bp._wave(mesh_um=3)])
    b.add_design_ports(app, bp.GEO)
    assert app.world.meshes()['mesh_W1'].args[0] == ['W1_sheet']
    assert logs[-1].endswith(', mesh 3 um')


def test_each_port_follows_its_own_switch():
    app = FakeApp()
    b, _ = bp._builder([bp._wave(mesh_on=False, mesh_um=3), bp._lumped('L1', mesh_on=True, mesh_um=5),
                        bp._lumped('L2', mesh_on=False, mesh_um=5)])
    b.add_design_ports(app, bp.GEO)
    assert set(app.world.meshes()) == {'mesh_L1'}
