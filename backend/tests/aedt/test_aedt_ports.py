"""Real-AEDT: driven-modal ports (renormalization, wave-port mesh window,
integration lines after ground-band cuts).

Opt-in (graphical AEDT 2025 R2): pytest backend/tests/aedt -m aedt
"""
from __future__ import annotations

import re

import pytest

import aedt_support as A

pytestmark = pytest.mark.aedt


def _wave(design, **kw):
    from backend.services import ports

    return {**ports.propose(design, 'wave', [[-0.5, -0.005], [-0.5, 0.005]], layer=1), 'name': 'W1', **kw}


def _edge(design, **kw):
    from backend.services import ports

    return {**ports.propose(design, 'edge', [[0.05, -0.05], [0.05, 0.05]], layer=1), 'name': 'L_pad', **kw}


def test_ports_renormalized_without_warnings(build):
    """(c) Renormalized wave + lumped port: no 'Renormaliz...' warning in the
    build's AEDT session, port post-processing on in the saved project, and
    each port renormalized to its own impedance."""
    d = A.cpw_to_pad()
    A.set_ports(d, [_wave(d, width_um=150, height_um=150), _edge(d, impedance_ohm=25)])
    b = build('renorm', d, A.base_settings('renorm'), messages_for=('HFSS_DrivenModal',))
    b.design_ok('drivenmodal')
    assert '2 port(s) renormalized' in b.log
    assert 'HFSS_DrivenModal' in b.messages, f'could not read the build session messages: {b.messages}'
    renorm = [m for m in b.messages['HFSS_DrivenModal'] if 'Renormaliz' in m]
    assert renorm == [], renorm
    txt = b.aedt.read_text(encoding='utf-8', errors='ignore')
    assert re.search(r'IncludePortPostProcessing\s*=\s*true', txt, re.I), 'port post-processing is off'
    assert len(re.findall(r"RenormImp\s*=\s*'50ohm'", txt)) >= 1
    assert len(re.findall(r"RenormImp\s*=\s*'25ohm'", txt)) >= 1
    with A.open_hfss(b.aedt, 'HFSS_DrivenModal') as app:
        want = {'W1': '50ohm', 'L_pad': '25ohm'}
        got = {}
        for bnd in A.boundaries(app, 'Wave Port') + A.boundaries(app, 'Lumped Port'):
            assert A.truthy(bnd.props.get('RenormalizeAllTerminals')), (bnd.name, bnd.props)
            got[bnd.name] = str(bnd.props['Modes']['Mode1'].get('RenormImp')).replace(' ', '')
        assert got == want


def test_wave_port_mesh_window(build):
    """(d) A wave port on the CPW at the chip edge with the local mesh window:
    the window is imprinted on the port sheet (more than one face, the tool
    sheet gone) and the port's length mesh is on the small window face only."""
    d = A.cpw_to_pad()
    A.set_ports(d, [_wave(d, width_um=150, height_um=150)])
    port = d['ports'][0]
    assert port['mesh_window'] and port['mesh_um'], port
    b = build('wavemesh', d, A.base_settings('wavemesh'))
    b.design_ok('drivenmodal')
    assert '(CPW window only)' in b.log, b.log[-2000:]
    with A.open_hfss(b.aedt, 'HFSS_DrivenModal') as app:
        names = app.modeler.object_names
        assert 'W1_sheet' in names and 'W1_fine' not in names, names
        faces = app.modeler['W1_sheet'].faces
        assert len(faces) > 1, 'mesh window was not imprinted on the port sheet'
        small = min(faces, key=lambda f: f.area)
        assert [p.name for p in A.boundaries(app, 'Wave Port')] == ['W1']
        ops = A.mesh_ops(app)
        assert 'mesh_W1' in ops, sorted(ops)
        op = ops['mesh_W1']
        assert [int(f) for f in op.get('Faces') or []] == [small.id], op
        assert A.to_um(op['MaxLength']) == pytest.approx(port['mesh_um']), op
        assert app.validate_simple()


def test_integration_lines_survive_band_cuts(build):
    """(g) A mesh rule with a ground band on the CPW: the bands are imprinted on
    the ground plane, and afterwards the ports' integration lines still run
    across their gaps - not to the origin."""
    from backend.services import mesh_rules

    d = A.cpw_to_pad()
    (rule,) = mesh_rules.propose(d, [0])  # the CPW trace
    d['mesh_rules'] = mesh_rules.normalize([{**rule, 'id': 'm1', 'name': 'mesh1', 'band': True}], d)
    A.set_ports(d, [_wave(d, width_um=150, height_um=150), _edge(d)])
    b = build('bandlines', d, A.base_settings('bandlines'))
    b.design_ok('drivenmodal')
    ox, oy = b.result['gds']['offset_um']
    with A.open_hfss(b.aedt, 'HFSS_DrivenModal') as app:
        bands = {k: v for k, v in A.mesh_ops(app).items() if '_ground_lvl' in k or k.startswith('mesh_ground_band')}
        assert bands and all(v.get('Faces') for v in bands.values()), 'no ground band was imprinted'
        bnds = {x.name: x for x in A.boundaries(app, 'Wave Port') + A.boundaries(app, 'Lumped Port')}
        assert sorted(bnds) == ['L_pad', 'W1']
        lines = {n: A.intline_um(x) for n, x in bnds.items()}
        for n, pts in lines.items():
            for x, y, _ in pts:
                assert abs(x) > 1 or abs(y) > 1, f'{n} integration line jumped to the origin: {pts}'
        # Wave port: on the port face (x = -500 um), across one CPW gap (|y| 5 -> 11 um).
        w = lines['W1']
        assert all(x == pytest.approx(-500 + ox, abs=0.5) for x, _, _ in w), w
        assert sorted(abs(y - oy) for _, y, _ in w) == pytest.approx([5.0, 11.0], abs=0.5), w
        # Lumped port: from the pad's right edge (x = 50) across its 20 um gap to ground.
        lp = lines['L_pad']
        assert sorted(x - ox for x, _, _ in lp) == pytest.approx([50.0, 70.0], abs=0.5), lp
        assert all(y == pytest.approx(oy, abs=0.5) for _, y, _ in lp), lp
        # Where AEDT pinned an end to a vertex, that vertex still exists there.
        oed = app.modeler.oeditor
        for n, bnd in bnds.items():
            for g, (x, y, z) in zip(bnd.props['Modes']['Mode1']['IntLine']['GeometryPosition'], lines[n]):
                if g.get('PositionType') != 'OnVertex':
                    continue
                pos = [A.to_um(v) for v in oed.GetVertexPosition(int(g['EntityID']))]
                assert pos == pytest.approx([x, y, z], abs=0.5), (n, g, pos)
        assert app.validate_simple()
