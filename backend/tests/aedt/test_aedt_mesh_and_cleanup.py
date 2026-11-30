"""Real-AEDT: gap fine-mesh rules (sheet and solid metal) and the cleanup of
leftover results before a rebuild.

Opt-in (graphical AEDT 2025 R2): pytest backend/tests/aedt -m aedt
"""
from __future__ import annotations

import re

import pytest

import aedt_support as A

pytestmark = pytest.mark.aedt


def _gap_design():
    """A pad in a cutout with a short CPW leaving it, on a 1 mm chip."""
    def r(x0, y0, x1, y1):  # um -> mm
        return A.sq(x0 / 1000, y0 / 1000, x1 / 1000, y1 / 1000)

    return A.make_design([A.shape(0, 'Q', 'pad', r(-100, -100, 100, 100)),
                          A.shape(1, 'Q', 'cut', r(-150, -150, 150, 150), True),
                          A.shape(2, 'cpw', 'trace', r(-5, 150, 5, 400)),
                          A.shape(3, 'cpw', 'cut', r(-11, 150, 11, 450), True)])


@pytest.mark.parametrize('layer_model', ['sheet', 'solid'])
def test_gap_mesh_rule(build, layer_model):
    """(f) A gap rule on the pad cutout + the CPW gap. Solid metal: a vacuum
    fill as thick as the metal, cut out of the vacuum box, meshed inside.
    2D sheet: the gap scored on the substrate's top face (no object for it),
    a surface length mesh on the faces inside."""
    from backend.services import mesh_rules

    d = _gap_design()
    props = mesh_rules.propose(d, [1, 3])
    gaps = [p for p in props if p.get('kind') == 'gap']
    assert len(gaps) == 1, props
    d['mesh_rules'] = mesh_rules.normalize([{**gaps[0], 'id': 'g1', 'name': 'gap1', 'length_um': 4,
                                             'length_edited': True}], d)
    s = A.base_settings(f'gap_{layer_model}', layer_model=layer_model, drivenmodal=False, eigenmode=True)
    b = build(f'gap_{layer_model}', d, s)
    b.design_ok('eigenmode')
    solid = layer_model == 'solid'
    with A.open_hfss(b.aedt, 'HFSS_Eigenmode') as app:
        fills = sorted(n for n in app.modeler.object_names if re.fullmatch(r'\w+_gap_lvl\d+(_\d+)?', n))
        assert bool(fills) == solid, app.modeler.object_names
        for n in fills:
            o = app.modeler[n]
            assert bool(o.is3d) == solid, (n, o.is3d)
            if solid:
                assert o.material_name.lower() == 'vacuum', (n, o.material_name)
        ops = A.mesh_ops(app)
        gap_ops = {k: v for k, v in ops.items() if k.startswith('mesh_gap_L1') or '_gap_lvl' in k}
        assert gap_ops, sorted(ops)
        if solid:
            listed = [v.get('Objects') or [] for v in gap_ops.values()]
            assert sorted(o for objs in listed for o in objs) == fills
        else:  # faces of the substrate, at its top (z = 0)
            assert all(v.get('Faces') for v in gap_ops.values()), gap_ops
            oed = app.modeler.oeditor
            for v in gap_ops.values():
                for f in v['Faces']:
                    for vid in oed.GetVertexIDsFromFace(int(f)):
                        assert abs(float(oed.GetVertexPosition(vid)[2])) < 1e-9, (f, v)
        for v in gap_ops.values():
            assert A.to_um(v['MaxLength']) == pytest.approx(4.0), v
            assert A.truthy(v.get('RefineInside')) == solid, v
        # The vacuum box: 1 x 1 mm, 430 um substrate + 500 um vacuum below and
        # above - minus the substrate, and on a solid layer minus the gap fills.
        m = s['model']
        full = 1.0 * 1.0 * (m['substrate_thickness'] + m['vacuum_below'] + m['vacuum_above']) / 1000
        sub = 1.0 * 1.0 * m['substrate_thickness'] / 1000
        fill_vol = sum(app.modeler[n].volume for n in fills) if solid else 0.0
        box = app.modeler['vacuum_box'].volume
        if solid:
            assert fill_vol > 0
            assert box == pytest.approx(full - sub - fill_vol, abs=0.02 * fill_vol), (box, full, sub, fill_vol)
        else:
            assert box == pytest.approx(full - sub, rel=1e-6), (box, full, sub)
        assert app.validate_simple()


def test_leftover_results_removed_before_open(build, tmp_path):
    """(h) A leftover <design>.results folder (and .asol) of a design the build
    replaces is deleted before AEDT opens the project; other designs' results
    stay."""
    d = A.pad_in_pocket()
    s = A.base_settings('cleanup', layer_model='sheet', drivenmodal=False, eigenmode=True)
    first = build('cleanup', d, s)
    first.design_ok('eigenmode')
    res = first.aedt.with_name(first.aedt.stem + '.aedtresults')
    stale = res / 'HFSS_Eigenmode.results'
    stale.mkdir(parents=True, exist_ok=True)
    (stale / 'aborted_solve.dat').write_text('stale', encoding='utf-8')
    (res / 'HFSS_Eigenmode.asol').write_text('stale', encoding='utf-8')
    other = res / 'SomeOtherDesign.results'
    other.mkdir(exist_ok=True)
    (other / 'keep.dat').write_text('keep', encoding='utf-8')

    second = build('cleanup', d, s)
    second.design_ok('eigenmode')
    assert 'Removed old results HFSS_Eigenmode.results' in second.log, second.log[-3000:]
    assert 'Removed old results HFSS_Eigenmode.asol' in second.log
    assert not (stale / 'aborted_solve.dat').exists()
    assert (other / 'keep.dat').exists()
    assert 'Replacing existing design HFSS_Eigenmode' in second.log


def test_band_cores_get_their_own_length(build):
    """A pad with a band inside its metal and a gap rule with a band inside its gap, on a 2D sheet layer: each core
    (lvl0, the part its band leaves) gets its own length - not the finer band's around it - and no "No ... faces
    found inside a fine-mesh outline" warning."""
    from backend.services import mesh_rules

    d = _gap_design()
    (metal,) = [p for p in mesh_rules.propose(d, [0]) if p.get('kind') != 'gap']
    (gap,) = [p for p in mesh_rules.propose(d, [1, 3]) if p.get('kind') == 'gap']
    d['mesh_rules'] = mesh_rules.normalize([
        {**metal, 'id': 'm1', 'name': 'pad', 'length_um': 8, 'length_edited': True, 'band': False, 'metal_band': True,
         'metal_band_steps': [{'width_um': 10, 'mesh_um': 2, 'mesh_edited': True}]},
        {**gap, 'id': 'g1', 'name': 'gap1', 'length_um': 4, 'length_edited': True, 'metal_band': True,
         'metal_band_steps': [{'width_um': 10, 'mesh_um': 1, 'mesh_edited': True}]}], d)
    s = A.base_settings('cores', layer_model='sheet', drivenmodal=False, eigenmode=True)
    b = build('cores', d, s)
    b.design_ok('eigenmode')
    assert 'faces found inside a fine-mesh outline' not in b.log, b.log[-3000:]
    with A.open_hfss(b.aedt, 'HFSS_Eigenmode') as app:
        ops = A.mesh_ops(app)

        def length(tag):
            found = [v for k, v in ops.items() if tag in k]
            assert found and all(v.get('Faces') for v in found), (tag, sorted(ops))
            return sorted({round(A.to_um(v['MaxLength']), 6) for v in found})

        assert length('_metal_lvl0') == [8.0] and length('_metal_lvl1') == [2.0]
        assert length('_gap_lvl0') == [4.0] and length('_gap_lvl1') == [1.0]
        assert app.validate_simple()
