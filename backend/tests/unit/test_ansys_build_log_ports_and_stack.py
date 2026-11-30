"""Characterization tests for corners of the simulation backend the other tests only touch in part: the build log
line of a gradient ground band, the exact port spec messages, and a chip stack's heights, bumps, substrates and gap
fill when the layer rows leave their thickness blank (or give a bad one)."""
import pytest
from fake_aedt import CHIP, GDS, default_gds, default_model, design_settings, install, world_with_metal

from backend.services import ansys_build as ab
from backend.services import ports, stack_sim


def _gds_job(tmp_path):
    settings = {'model': default_model()}
    for key in ('eigenmode', 'drivenmodal', 'q3d', 'maxwell'):
        settings[key] = design_settings(key, enabled=False)
    return {'design': {'units': 'mm', 'bounds': CHIP, 'chips': [{'name': 'main', 'bounds': CHIP}]},
            'settings': settings, 'action': 'gds',
            'paths': {'gds': GDS, 'results_dir': str(tmp_path / 'results'), 'aedt': str(tmp_path / 'proj.aedt')}}


def test_a_gradient_ground_band_is_logged_strip_by_strip(monkeypatch, tmp_path):
    install(monkeypatch, world_with_metal())
    monkeypatch.setattr(ab, 'write_gds', lambda design, model, path, jj_wires=True, gds_layers=False: {**default_gds(),
                                                                                                                   'path': str(path)})
    job = _gds_job(tmp_path)
    job['design']['mesh_rules'] = [
        {'name': 'p', 'label': 'P', 'length_um': 3, 'band': True, 'band_um': 30,
         'band_steps': [{'width_um': 10, 'mesh_um': 1, 'from_um': 0, 'to_um': 10},
                        {'width_um': 20, 'mesh_um': 5, 'from_um': 10, 'to_um': 30}]},
        {'name': 'q', 'label': 'Q', 'length_um': 2, 'band': False},
    ]
    logs = []
    ab.build(job, logs.append)
    assert '  fine mesh p (P): 3 um, ground gradient band 30 um wide in 2 divisions: 10 um at 1 um, 20 um at 5 um' \
        in logs
    assert '  fine mesh q (Q): 2 um' in logs


@pytest.mark.parametrize('spec, msg', [
    ({'kind': 'lumped', 'method': 'edge', 'edge': [[0, 0], [0, 0.01]], 'normal': [0, 0], 'length_um': 5},
     'P: the edge needs a direction.'),
    ({'kind': 'wave', 'edge': [[0, 0], [0, 0.01]], 'center': [0, 0], 'normal': [0, 0]},
     'P: the port needs a direction.'),
    ({'kind': 'wave', 'edge': [[0, 0], [0, 0.01]], 'center': [0, 0], 'normal': [1, 0],
      'line_user': [[0, 0]]}, 'P: the integration line needs two points.'),
    ({'kind': 'lumped', 'method': 'line', 'a': [0, 0], 'b': [0, 0.01], 'line_user': [[0, 0], [0, 0], [0, 1]]},
     'P: the integration line needs two points.'),
    ({'kind': 'lumped', 'method': 'line', 'a': [0, 0], 'b': [0, 0.01], 'line_user': [[0, 0], [0, 0]]},
     'The edge or line has no length.'),
    ({'kind': 'lumped', 'method': 'line', 'a': [0, 0], 'b': [0, 0.01], 'line_user': [[0, 0], None]},
     'Port 1: the integration line is required.'),
])
def test_port_spec_messages(spec, msg):
    design = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'shapes': [{'layer': 1}], 'ground': []}
    with pytest.raises(ports.PortError) as exc:
        ports.normalize([{'name': 'P', **spec}], design)
    assert str(exc.value) == msg


def _stack_design():
    chips = [{'id': 'L1', 'label': 'Bottom', 'index': 0, 'flipped': False, 'z_bottom': -0.5, 'z_top': 0.0, 'z_face': 0.0,
              'layers': {'1': 1}, 'material': 'silicon'},
             {'id': 'L2', 'label': 'Top', 'index': 1, 'flipped': True, 'z_bottom': 0.012, 'z_top': 0.512, 'z_face': 0.012,
              'layers': {'1': 1001}, 'material': 'sapphire'}]
    fixtures = [{'id': 'b1', 'kind': 'bump', 'shape': 'round', 'chip': 'L1', 'to': 'L2', 'x': 0.1, 'y': 0.2, 'size': 0.025}]
    return {'units': 'mm',
            'chips': [{'name': 'L1', 'bounds': [-1, -1, 1, 1]}, {'name': 'L2', 'bounds': [-0.5, -0.5, 0.5, 0.5]}],
            'stack': {'whole': True, 'chips': chips, 'fixtures': fixtures}}


def _snapshot(thickness):
    design = _stack_design()
    model = {'layers': [{'layer': 1, 'name': 'm1', 'elevation': 0.5, 'thickness': thickness, 'include': True},
                        {'layer': 1001, 'name': 'm2', 'elevation': 1.0, 'thickness': thickness, 'include': True}],
             'substrate_material': 'silicon', 'substrate_permittivity': 11.7}
    resolved = stack_sim.resolve_model(model, design)
    spec = stack_sim.mesh_stack(design, model)
    return {
        'rows': [(r['elevation'], r['elevation_rel'], r['down'], r['face_um']) for r in resolved['layers']],
        'layers': [(x['elevation_um'], x['thickness_um'], x['sheet']) for x in spec['layers']],
        'bumps': [(p['z0_um'], p['z1_um'], p['size_um'], p['center_um']) for p in spec['bumps']],
        'substrates': [(s['material'], s['permittivity'], s['loss_tangent'], s['rect_um'], s['z0_um'], s['z1_um'])
                       for s in spec['substrates']],
        'outline': spec['outline_um'], 'z': spec['z_range_um'],
        'fills': stack_sim.gap_fills(design, {**resolved, 'stack_gap_fill': 'dielectric'}),
        'outline_scaled': stack_sim.outline_um(design, 1.0),
    }


_SUBS_ETC = ("'substrates': [('silicon', 11.7, 1e-07, [-1000.0, -1000.0, 1000.0, 1000.0], -500.0, 0.0), "
             "('sapphire', 10.0, 1e-08, [-500.0, -500.0, 500.0, 500.0], 12.0, 512.0)], "
             "'outline': [-1000.0, -1000.0, 1000.0, 1000.0], 'z': [-500.0, 512.0], "
             "'fills': [{'between': ['L1', 'L2'], 'rect_um': [-500.0, -500.0, 500.0, 500.0], 'z0_um': 0.0, "
             "'z1_um': 12.0, 'permittivity': 3.0, 'loss_tangent': 0.0}], 'outline_scaled': [-1.0, -1.0, 1.0, 1.0]}")
_SHEET = ("{'rows': [(0.5, 0.5, False, 0.0), (11.0, 1.0, True, 12.0)], 'layers': [(0.5, 0.0, True), (11.0, 0.0, True)], "
          "'bumps': [(0.5, 11.0, 25.0, [100.0, 200.0])], ")
# The values the code gives for a 12 um gap and a 25 um bump. A blank, 0 or unreadable thickness makes the metal a sheet.
SNAPSHOTS = {
    'None': _SHEET + _SUBS_ETC,
    "''": _SHEET + _SUBS_ETC,
    '0': _SHEET + _SUBS_ETC,
    '100': ("{'rows': [(0.5, 0.5, False, 0.0), (10.9, 1.0, True, 12.0)], 'layers': [(0.5, 0.1, False), (10.9, 0.1, False)], "
            "'bumps': [(0.6, 10.9, 25.0, [100.0, 200.0])], " + _SUBS_ETC),
    "'bad'": _SHEET + _SUBS_ETC,
}


@pytest.mark.parametrize('thickness', [None, '', 0, 100, 'bad'])
def test_stack_heights_bumps_substrates_and_fills(thickness):
    assert repr(_snapshot(thickness)) == SNAPSHOTS[repr(thickness)]
