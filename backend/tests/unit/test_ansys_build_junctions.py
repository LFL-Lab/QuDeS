"""ansys_build junctions: settings rows (Lj / Cj / Rj), the junction GDS
layer imported as sheets, matched to the junctions by center, and turned into
a lumped RLC (eigenmode, EPR) or a lumped port (driven modal) - against the
fake AEDT in fake_aedt.py.

What the rest of the pipeline relies on: sheets are named JJ<i>_<name>, sit
at the metal's top surface, carry an integration line (the current direction,
also written as a non-model polyline JJline<i> for pyEPR) and return the
Lj / Cj variable names and their own mesh length.
"""
import pytest
from fake_aedt import GDS, FakeApp, default_gds, default_model, layer_row, make_builder

from backend.services.ansys_build import BuildError

JLAYER = 100


def _jj(n, center, key=None, **kw):
    """A drawn junction as write_gds() lists it."""
    return {'key': key or f'jj/J{n}', 'row_key': f'J{n}', 'component': 'jj', 'element': f'J{n}', 'layer': 1,
            'center_um': list(center), **kw}


def _setup(junctions, sheets, rows=None, layers=None):
    """A builder whose GDS has `junctions`, and an app whose junction layer
    imports as the `sheets` rectangles (um)."""
    model = default_model(junctions=rows if rows is not None else [], layers=layers or [layer_row()])
    b, logs = make_builder(model=model, gds=default_gds(junctions=junctions, junction_layer=JLAYER))
    app = FakeApp()
    app.world.gds[(GDS, JLAYER)] = list(sheets)
    return b, app, logs


def _row(n, lj='10nH', cj='0fF', rj=''):
    return {'key': f'J{n}', 'lj': lj, 'cj': cj, 'rj': rj}


# ---------------------------------------------------------------- settings rows


def test_junction_rows_take_lj_cj_rj_from_the_settings_row():
    """Each junction gets Lj/Cj/Rj from its settings row, found by row_key
    (a symmetric SQUID's two junctions share one row); other row fields
    (e.g. the row's own 'key') do not overwrite the junction's."""
    b, _ = make_builder(model=default_model(junctions=[{**_row(1, lj='12nH'), 'extra': 1}]),
                        gds=default_gds(junctions=[_jj(1, (0, 0)), {**_jj(2, (5, 0)), 'row_key': 'J1'}]))
    rows = b.junction_rows()
    assert [(r['key'], r['lj']) for r in rows] == [('jj/J1', '12nH'), ('jj/J2', '12nH')]
    assert 'extra' not in rows[0]


def test_junction_without_settings_defaults_to_10nH_with_a_warning():
    """A junction missing from the settings table still simulates, at
    Lj = 10 nH, and the user is warned. Without row_key: its key is used."""
    j = _jj(1, (0, 0))
    del j['row_key']
    b, _ = make_builder(gds=default_gds(junctions=[j]))
    (r,) = b.junction_rows()
    assert (r['lj'], r['cj'], r['rj']) == ('10nH', '0fF', '')
    assert b.warnings == ['No junction settings for jj/J1 - using Lj=10nH.']


# ---------------------------------------------------------------- import


def test_no_junctions_imports_nothing():
    b, app, _ = _setup([], [])
    assert b.import_junctions(app, 'rlc') == []
    assert not app.world.calls


def test_sheets_are_matched_to_junctions_by_center_and_named():
    """The imported sheets come back in arbitrary (name) order: each
    junction takes the nearest remaining sheet by bounding-box center and it
    is renamed JJ<i>_<element> (drawn junctions) or JJ<i>_<component>."""
    far, near = (95, -5, 105, 5), (-5, -5, 5, 5)  # imported in this order
    jjs = [_jj(1, (0, 0)), {**_jj(2, (100, 0)), 'component': 'Q2', 'element': 'x'}]
    b, app, _ = _setup(jjs, [far, near], rows=[_row(1), _row(2)])
    out = b.import_junctions(app, 'rlc')
    assert [o['sheet'] for o in out] == ['JJ1_J1', 'JJ2_Q2']
    cx = [sum(app.modeler[o['sheet']].bounding_box[0:4:3]) / 2 for o in out]
    assert cx == pytest.approx([0.0, 0.1])


def test_junction_sheets_are_imported_at_the_metal_top_surface():
    """z = layer_top_z: on a 150 nm solid the sheets sit at z = 0.15 um, so
    their edges lie on the conductors' top edges; the import is 0 thick."""
    b, app, _ = _setup([_jj(1, (0, 0))], [(-5, -5, 5, 5)], rows=[_row(1)])
    b.import_junctions(app, 'rlc')
    (imp,) = app.world.find('import_gds_3d')
    assert imp.args == (GDS, {JLAYER: (pytest.approx(0.15), 0)})
    b2, app2, _ = _setup([_jj(1, (0, 0))], [(-5, -5, 5, 5)], rows=[_row(1)],
                         layers=[layer_row(model='sheet', elevation=2)])
    b2.import_junctions(app2, 'rlc')
    assert app2.world.find('import_gds_3d')[0].args[1] == {JLAYER: (2.0, 0)}


def test_junctions_on_layers_at_different_heights_use_the_lowest():
    """All junctions share one import: at the lowest top surface, warned."""
    layers = [layer_row(1), layer_row(2, name='m2', elevation=1)]
    jjs = [_jj(1, (0, 0)), {**_jj(2, (100, 0)), 'layer': 2}]
    b, app, _ = _setup(jjs, [(-5, -5, 5, 5), (95, -5, 105, 5)], rows=[_row(1), _row(2)], layers=layers)
    b.import_junctions(app, 'rlc')
    assert app.world.find('import_gds_3d')[0].args[1][JLAYER][0] == pytest.approx(0.15)
    assert any('different heights' in w for w in b.warnings)


def test_empty_junction_import_is_an_error():
    b, app, _ = _setup([_jj(1, (0, 0))], [])
    with pytest.raises(BuildError, match='junction layer produced no objects'):
        b.import_junctions(app, 'rlc')


def test_more_junctions_than_sheets_warns_and_stops():
    b, app, _ = _setup([_jj(1, (0, 0)), _jj(2, (100, 0))], [(-5, -5, 5, 5)], rows=[_row(1), _row(2)])
    out = b.import_junctions(app, 'rlc')
    assert len(out) == 1
    assert 'No imported sheet left for junction jj/J2.' in b.warnings


# ---------------------------------------------------------------- integration line


def _line(b, app, mode='rlc'):
    b.import_junctions(app, mode)
    call = app.world.find('assign_lumped_rlc_to_sheet' if mode == 'rlc' else 'lumped_port')[0]
    return call['start_direction'] if mode == 'rlc' else call['integration_line']


def test_drawn_junction_line_is_used_as_the_integration_line():
    """A drawn junction knows its current direction (line_um, any angle):
    it is the integration line, at the sheet height, in mm."""
    j = _jj(1, (0, 0), line_um=[[-3, -1], [3, 1]])
    b, app, _ = _setup([j], [(-5, -5, 5, 5)], rows=[_row(1)])
    start, end = _line(b, app)
    assert start == pytest.approx([-0.003, -0.001, 0.00015]) and end == pytest.approx([0.003, 0.001, 0.00015])


def test_auto_direction_is_along_the_longer_side():
    """Without line_um: across the sheet along its longer side ('auto'),
    through the center."""
    b, app, _ = _setup([_jj(1, (0, 0))], [(-10, -2, 10, 2)], rows=[_row(1)])
    assert _line(b, app) == [pytest.approx([-0.01, 0, 0.00015]), pytest.approx([0.01, 0, 0.00015])]
    b, app, _ = _setup([_jj(1, (0, 0))], [(-2, -10, 2, 10)], rows=[_row(1)])
    assert _line(b, app) == [pytest.approx([0, -0.01, 0.00015]), pytest.approx([0, 0.01, 0.00015])]


def test_explicit_direction_overrides_auto():
    b, app, _ = _setup([_jj(1, (0, 0), direction='y')], [(-10, -2, 10, 2)], rows=[_row(1)])
    start, end = _line(b, app)
    assert start[:2] == pytest.approx([0, -0.002]) and end[:2] == pytest.approx([0, 0.002])


def test_reference_polyline_for_pyepr_is_not_model_geometry():
    """JJline<i>: the integration line as a polyline pyEPR integrates the
    current along; model=False keeps it out of the mesh / solve."""
    b, app, _ = _setup([_jj(1, (0, 0))], [(-10, -2, 10, 2)], rows=[_row(1)])
    (out,) = b.import_junctions(app, 'rlc')
    assert out['line'] == 'JJline1' and app.modeler['JJline1'].model is False
    (pl,) = app.world.find('modeler.create_polyline')
    assert pl.args[0] == [pytest.approx([-0.01, 0, 0.00015]), pytest.approx([0.01, 0, 0.00015])]


# ---------------------------------------------------------------- RLC / port


def test_rlc_mode_uses_design_variables():
    """Lumped RLC (parallel): Lj<i> / Cj<i> / Rj<i> are design variables
    (so pyEPR and sweeps can change them) and the boundary refers to them;
    the capacitor is on only for a non-zero Cj, the resistor only with Rj."""
    b, app, logs = _setup([_jj(1, (0, 0)), _jj(2, (100, 0))], [(-5, -5, 5, 5), (95, -5, 105, 5)],
                          rows=[_row(1, lj='12 nH', cj='2 fF', rj='1 kOhm'), _row(2)])
    out = b.import_junctions(app, 'rlc')
    assert app.variables == {'Lj1': '12nH', 'Cj1': '2fF', 'Rj1': '1kOhm', 'Lj2': '10nH', 'Cj2': '0fF'}
    first, second = app.world.find('boundary.update')
    assert first.args[0] == 'RLC_JJ1' and first['props'] == {'Inductance': 'Lj1', 'UseCap': True,
                                                             'Capacitance': 'Cj1', 'UseResist': True,
                                                             'Resistance': 'Rj1'}
    assert second['props'] == {'Inductance': 'Lj2'}  # 0 fF, no R: L only
    rlc = app.world.find('assign_lumped_rlc_to_sheet')[0]
    assert rlc.args == ('JJ1_J1',) and rlc['rlc_type'] == 'Parallel' and rlc['name'] == 'RLC_JJ1'
    assert [(o['lj_var'], o['cj_var']) for o in out] == [('Lj1', 'Cj1'), ('Lj2', 'Cj2')]
    assert '  2 junction(s) as lumped RLC' in logs
    assert not b._renorm


def test_rlc_without_lj_is_a_plain_resistor_and_not_a_junction_for_epr():
    """An empty (or 0) Lj is no inductor: the RLC is the resistor alone (a 50 ohm termination) - no Lj variable, the
    inductor switched off - and pyEPR, which needs an inductance, is not handed it. Nothing at all is an error."""
    b, app, _ = _setup([_jj(1, (0, 0)), _jj(2, (100, 0))], [(-5, -5, 5, 5), (95, -5, 105, 5)],
                       rows=[_row(1, lj='', rj='50ohm'), _row(2, lj='0nH', rj='0.05kOhm')])
    out = b.import_junctions(app, 'rlc')
    assert app.variables == {'Cj1': '0fF', 'Rj1': '50ohm', 'Cj2': '0fF', 'Rj2': '0.05kOhm'}
    first, second = app.world.find('boundary.update')
    assert first['props'] == {'UseInduct': False, 'UseResist': True, 'Resistance': 'Rj1'}
    assert second['props'] == {'UseInduct': False, 'UseResist': True, 'Resistance': 'Rj2'}
    assert [o['lj_var'] for o in out] == [None, None]
    b2, app2, _ = _setup([_jj(1, (0, 0))], [(-5, -5, 5, 5)], rows=[_row(1, lj='')])
    with pytest.raises(BuildError, match='no Lj, Cj or Rj'):
        b2.import_junctions(app2, 'rlc')


def test_failed_rlc_is_an_error():
    b, app, _ = _setup([_jj(1, (0, 0))], [(-5, -5, 5, 5)], rows=[_row(1)])
    app.fail.add('assign_lumped_rlc_to_sheet')
    with pytest.raises(BuildError, match='lumped RLC for JJ1_J1'):
        b.import_junctions(app, 'rlc')


def test_port_mode_makes_50_ohm_lumped_ports_renormalized_later():
    """Driven modal with junction_mode 'port': each junction sheet is a
    50 ohm lumped port JJport<i>, created with renormalize=False and queued
    for renormalization in port_post_processing (renorm_later) - AEDT warns
    about renormalized ports while port post-processing is still off."""
    b, app, logs = _setup([_jj(1, (0, 0))], [(-5, -5, 5, 5)], rows=[_row(1)])
    b.import_junctions(app, 'port')
    (lp,) = app.world.find('lumped_port')
    assert lp['assignment'] == 'JJ1_J1' and lp['name'] == 'JJport1'
    assert lp['impedance'] == 50 and lp['renormalize'] is False
    assert [(p.name, imp) for p, imp in b._renorm] == [('JJport1', 50)]
    assert not app.world.find('assign_lumped_rlc_to_sheet')
    assert app.variables['Lj1'] == '10nH'  # variables exist in port mode too
    assert '  1 junction(s) as lumped ports' in logs


def test_junction_mesh_length_is_carried_to_the_result():
    """A junction's own fine mesh (mesh_um from the GDS summary) comes back
    with it, for Builder.mesh()."""
    b, app, _ = _setup([_jj(1, (0, 0), mesh_um=0.5), _jj(2, (100, 0))], [(-5, -5, 5, 5), (95, -5, 105, 5)],
                       rows=[_row(1), _row(2)])
    out = b.import_junctions(app, 'rlc')
    assert [o['mesh_um'] for o in out] == [0.5, None]
    assert out[0]['key'] == 'jj/J1'


def test_long_junction_names_are_truncated():
    """AEDT object names are capped at 60 characters."""
    b, app, _ = _setup([_jj(1, (0, 0), element='x' * 80)], [(-5, -5, 5, 5)], rows=[_row(1)])
    (out,) = b.import_junctions(app, 'rlc')
    assert len(out['sheet']) == 60 and out['sheet'].startswith('JJ1_xxx')
