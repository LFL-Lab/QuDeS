"""Real-AEDT: drawn junctions (SQUIDs, solid metal, junction fine mesh).

Opt-in (graphical AEDT 2025 R2): pytest backend/tests/aedt -m aedt
"""
from __future__ import annotations

import math

import pytest

import aedt_support as A

pytestmark = pytest.mark.aedt

TOL = 0.05  # um


def _squid_design():
    d = A.pad_in_pocket(with_metal_jj=True)
    return A.add_wire_junction(d, kind='squid_asym', name='SQ')


@pytest.fixture(scope='module')
def squid_build(tmp_path_factory):
    """(a) One build, two designs: HFSS driven modal (junctions as ports) and
    eigenmode (junctions as lumped RLC), asymmetric SQUID 8 / 12 nH."""
    s = A.base_settings('squid', eigenmode=True,
                        junctions=[{'key': 'jj/SQ/a', 'lj': '8nH', 'cj': '0fF', 'rj': ''},
                                   {'key': 'jj/SQ/b', 'lj': '12nH', 'cj': '0fF', 'rj': ''}])
    out = tmp_path_factory.mktemp('squid')
    return A.run_build(out, 'squid', _squid_design(), s)


def test_squid_drivenmodal(squid_build):
    b = squid_build
    b.design_ok('drivenmodal')
    # Only the drawn SQUID's two gaps: Qiskit Metal's rect_jj is not simulated.
    assert sorted(j['key'] for j in b.result['gds']['junctions']) == ['jj/SQ_a', 'jj/SQ_b']
    with A.open_hfss(b.aedt, 'HFSS_DrivenModal') as app:
        sheets = A.jj_sheets(app)
        assert len(sheets) == 2, sheets
        assert sorted(s[-2:] for s in sheets) == ['_a', '_b'], sheets
        # The loop: its two arms (with a gap each) 12 um apart (as set), at the point.
        ox, oy = b.result['gds']['offset_um']
        c = [A.center_um(app, s) for s in sheets]
        assert math.hypot(c[0][0] - c[1][0], c[0][1] - c[1][1]) == pytest.approx(12.0, abs=0.5)
        for x, y, _ in c:
            assert y == pytest.approx(150.0 + oy, abs=1.0)
            assert abs(x - ox) == pytest.approx(6.0, abs=0.5)
        ports = A.boundaries(app, 'Lumped Port')
        assert sorted(p.name for p in ports) == ['JJport1', 'JJport2']
        assert sorted(p.props['Objects'][0] for p in ports) == sheets
        # Each junction port carries its junction's complex impedance (Lj at the 5 GHz solution
        # frequency), not 50 ohm: j w L = j251.327 ohm for 8 nH, j376.991 ohm for 12 nH.
        assert sorted(p.props['Impedance'] for p in ports) == ['0+251.327412287j ohm', '0+376.991118431j ohm']
        assert sorted(m['RenormImp'] for p in ports for m in p.props['Modes'].values()) == [
            '0+251.327412287j ohm', '0+376.991118431j ohm']
        metal = [n for n in app.modeler.object_names if n.startswith('metal_L1')]
        assert metal, app.modeler.object_names
        # Loop metal: a metal body reaches across the loop (both arms) at its pad-side bar.
        assert any(bb[0] <= ox - 6 and bb[3] >= ox + 6 and bb[1] <= 150 + oy - 5 <= bb[4]
                   for bb in (A.bbox_um(app, n) for n in metal)), 'no metal body spans the SQUID loop'
        assert app.validate_simple()


def test_squid_eigenmode(squid_build):
    b = squid_build
    b.design_ok('eigenmode')
    with A.open_hfss(b.aedt, 'HFSS_Eigenmode') as app:
        rlcs = A.boundaries(app, 'Lumped RLC')
        assert len(rlcs) == 2, [r.name for r in rlcs]
        want = {'_a': '8nH', '_b': '12nH'}
        seen = set()
        for r in rlcs:
            var = r.props['Inductance']
            assert var in ('Lj1', 'Lj2'), var
            sheet = r.props['Objects'][0]
            assert str(app[var]).replace(' ', '') == want[sheet[-2:]], (r.name, sheet, var, app[var])
            seen.add(var)
        assert seen == {'Lj1', 'Lj2'}
        assert not A.boundaries(app, 'Lumped Port')
        assert app.validate_simple()


def test_solid_metal_sheets_on_top(build):
    """(b) 1 um thick solid metal: junction sheets, the lumped-port sheet and
    every integration line sit at z = top of the metal (1 um)."""
    from backend.services import ports

    d = A.add_wire_junction(A.pad_in_pocket(), kind='squid_sym', name='SQ')
    prop = ports.propose(d, 'edge', [[-0.05, 0.0], [-0.05, 0.1]], layer=1)  # pad's left edge -> ground
    A.set_ports(d, [{**prop, 'name': 'LP1'}])
    s = A.base_settings('topz', thickness_nm=1000,
                        junctions=[{'key': 'jj/SQ', 'lj': '10nH', 'cj': '0fF', 'rj': ''}])
    b = build('topz', d, s)
    b.design_ok('drivenmodal')
    top = 1.0
    with A.open_hfss(b.aedt, 'HFSS_DrivenModal') as app:
        metal = [n for n in app.modeler.object_names if n.startswith('metal_L1')]
        assert metal and all(A.bbox_um(app, n)[5] == pytest.approx(top, abs=TOL) for n in metal)
        sheets = A.jj_sheets(app) + ['LP1_sheet']
        assert len(sheets) == 3, app.modeler.object_names
        for n in sheets:
            bb = A.bbox_um(app, n)
            assert bb[2] == pytest.approx(top, abs=TOL) and bb[5] == pytest.approx(top, abs=TOL), (n, bb)
        ports_ = A.boundaries(app, 'Lumped Port')
        assert sorted(p.name for p in ports_) == ['JJport1', 'JJport2', 'LP1']
        for p in ports_:
            for pt in A.intline_um(p):
                assert pt[2] == pytest.approx(top, abs=TOL), (p.name, pt)
        assert app.validate_simple()


def test_junction_fine_mesh(build):
    """(e) Junction fine mesh from the Fine mesh list, lengths edited: a 'port'
    rule on the junction gives its sheet mesh_jj on its surface (RefineInside
    off) at the edited length; a 'metal' rule on the jj wire gives a region
    mesh on the pad-side body and a ground band on the plane."""
    from backend.services import mesh_rules, virtual_shapes

    d = A.cpw_to_pad(pocket_top=0.12)
    A.add_wire_junction(d, name='J1', pos=(0, 0.085), points=((0, 0.045), (0, 0.125)))
    d['mesh_rules'] = mesh_rules.normalize([
        {'id': 'm1', 'name': 'mesh_J1', 'kind': 'port', 'shapes': [['jj', 'p1']], 'length_um': 0.7,
         'length_edited': True},
        {'id': 'm2', 'name': 'mesh_wire1', 'kind': 'metal', 'shapes': [[virtual_shapes.JJ_WIRE, 'wire1']],
         'length_um': 1.5, 'length_edited': True, 'band': True, 'band_mesh_um': 1.5, 'band_mesh_edited': True},
    ], d)
    s = A.base_settings('meshjj', junctions=[{'key': 'jj/J1', 'lj': '10nH', 'cj': '0fF', 'rj': ''}])
    b = build('meshjj', d, s)
    b.design_ok('drivenmodal')
    assert 'mesh: 0.7 um on 1 junction sheet(s)' in b.log
    with A.open_hfss(b.aedt, 'HFSS_DrivenModal') as app:
        ops = A.mesh_ops(app)
        assert 'mesh_jj' in ops, sorted(ops)
        jj = ops['mesh_jj']
        assert not A.truthy(jj.get('RefineInside')), jj
        assert A.to_um(jj['MaxLength']) == pytest.approx(0.7), jj
        assert jj.get('Objects') == A.jj_sheets(app), jj
        regions = {k: v for k, v in ops.items() if k.startswith('mesh_metal_region') or '_metal_lvl' in k}
        bands = {k: v for k, v in ops.items() if k.startswith('mesh_ground_band') or '_ground_lvl' in k}
        assert regions, f'no PEC region mesh op: {sorted(ops)}'
        assert bands, f'no PEC ground band mesh op: {sorted(ops)}'
        for v in [*regions.values(), *bands.values()]:
            assert A.to_um(v['MaxLength']) == pytest.approx(1.5), v
        # the band is imprinted on the plane (one body): faces of it meshed, no strip objects
        assert all(v.get('Faces') for v in bands.values()), bands
        assert not any('_band' in n or '_ground_lvl' in n for n in app.modeler.object_names)
        assert app.validate_simple()
