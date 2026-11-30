"""The design's GDS grid (services/gds_grid.py): one database unit, 1 nm by default or the finer unit of an imported
file, or a two-step snap (coarse, then fine). It is checked in the document, carried by the build, the scripts and a
stack's chips, and honored by the GDS export, Simulate's geometry, the mesh spec and the DRC's design GDS (GDS 4 Fab:
test_gdsfab_grid.py)."""
import json

import gdstk
import klayout.db as db
import numpy as np
import pytest

from backend.services import design_loader, drc_design, gds_export, gds_grid
from backend.services.layout import common
from backend.services.layout import document as docmod
from backend.services.layout import engine_metal as em
from backend.services.layout import imported_polygons, manager
from backend.services.layout import stack as stack_mod

# A pad (mm) whose corners show which grid they went through. In um its right edge is at 100.0034 and its top at
# 50.0021: 1 nm alone gives 100.003 and 50.002, 5 nm then 1 nm gives 100.005 and 50.0, and 4 nm then 2 nm gives
# 100.004 and 50.004.
RIGHT_MM, TOP_MM = 0.1000034, 0.0500021


def _design(grid=None):
    pad = [[[-0.1, -0.05], [RIGHT_MM, -0.05], [RIGHT_MM, TOP_MM], [-0.1, TOP_MM], [-0.1, -0.05]]]
    shapes = [{'id': 0, 'component': 'P', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [pad], 'lines': []}]
    d = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}],
         'layers': [1], 'shapes': shapes, 'ground': [], 'components': []}
    if grid is not None:
        d['gds_grid_um'] = grid
    return d


def _pad_points(path):
    lib = gdstk.read_gds(str(path))
    return lib, np.concatenate([p.points for p in lib.top_level()[0].polygons if p.layer == 1])


# --- the setting ------------------------------------------------------------------------------------------------------

def test_the_default_is_one_1_nm_unit_and_is_not_stored():
    assert gds_grid.validate(None) == (0.001,)
    assert gds_grid.steps_of({}) == (0.001,) and gds_grid.unit_um({}) == 0.001
    assert gds_grid.setting([0.001]) is None and gds_grid.setting(None) is None
    assert gds_grid.setting(0.0005) == [0.0005]
    assert gds_grid.setting([0.005, 0.001]) == [0.005, 0.001]
    assert gds_grid.TWO_STEP_DEFAULT_UM == (0.005, 0.001)
    assert gds_grid.label([0.005, 0.001]) == '5 nm, then 1 nm' and gds_grid.label(None) == '1 nm'


@pytest.mark.parametrize('bad, why', [
    ([0.005, 0.002], 'whole multiple'),   # 2.5 times
    ([0.001, 0.005], 'whole multiple'),   # the coarse one is finer
    ([0.001, 0.001], 'whole multiple'),   # the same step twice is not two steps
    ([0], 'above 0'), ([-0.001], 'above 0'), ([0.005, 0], 'above 0'), (['x'], 'a number'),
    ([0.01, 0.005, 0.001], 'at most 2'),
])
def test_a_grid_that_is_not_valid_is_refused(bad, why):
    with pytest.raises(gds_grid.GridError, match=why):
        gds_grid.validate(bad)
    with pytest.raises(docmod.LayoutDocError, match=why):
        docmod.normalize({'name': 'g', 'gds_grid_um': bad})


def test_the_document_keeps_the_grid_only_when_it_is_not_the_default():
    assert 'gds_grid_um' not in docmod.normalize({'name': 'g'})
    assert 'gds_grid_um' not in docmod.normalize({'name': 'g', 'gds_grid_um': [0.001]})
    assert docmod.normalize({'name': 'g', 'gds_grid_um': [0.005, 0.001]})['gds_grid_um'] == [0.005, 0.001]
    assert docmod.normalize({'name': 'g', 'gds_grid_um': [0.0005]})['gds_grid_um'] == [0.0005]
    # a saved document comes back with the same grid
    saved = json.loads(json.dumps(docmod.normalize({'name': 'g', 'gds_grid_um': [0.004, 0.002]})))
    assert docmod.normalize(saved)['gds_grid_um'] == [0.004, 0.002]


def test_scripts_and_stack_chips_carry_the_grid():
    doc = {'chip': {'size_x': 6, 'size_y': 6}, 'gds_grid_um': [0.005, 0.001]}
    line = next(ln for ln in common.chip_lines(doc) if ln.startswith('QUDES_GDS_GRID_UM'))
    namespace = {}
    exec(line, namespace)
    assert namespace['QUDES_GDS_GRID_UM'] == [0.005, 0.001]
    assert not any('QUDES_GDS_GRID_UM' in ln for ln in common.chip_lines({'chip': doc['chip']}))
    stacked = docmod.normalize({'name': 't', 'gds_grid_um': [0.005, 0.001],
                                'stack': [{'id': 'chip1', 'size_x': 5, 'size_y': 3, 'thickness': 0.5},
                                          {'id': 'chip2', 'size_x': 4, 'size_y': 2, 'thickness': 0.5, 'flipped': True,
                                           'gap': 0.012}]})
    assert stack_mod.sub_doc(stacked, 'chip2')['gds_grid_um'] == [0.005, 0.001]


def test_stamp_records_a_grid_and_takes_the_default_off():
    out = {'shapes': [], 'gds_grid_um': [0.005, 0.001]}
    gds_grid.stamp(out, [0.004, 0.002])
    assert out['gds_grid_um'] == [0.004, 0.002]
    gds_grid.stamp(out, None)
    assert 'gds_grid_um' not in out


def test_a_build_records_the_grid_and_says_when_its_tool_rounds_to_1_nm(monkeypatch):
    monkeypatch.setattr(manager, '_require', lambda tool: None)
    monkeypatch.setattr(manager, '_build_chip', lambda doc: {'ok': True, 'design': {'shapes': []}})
    out = manager.build({'tool': 'metal', 'name': 'g', 'gds_grid_um': [0.005, 0.001]})
    assert out['design']['gds_grid_um'] == [0.005, 0.001] and not out.get('notes')
    assert 'gds_grid_um' not in manager.build({'tool': 'metal', 'name': 'g'})['design']
    fine = manager.build({'tool': 'gdswell', 'name': 'g', 'gds_grid_um': [0.0005]})
    assert fine['design']['gds_grid_um'] == [0.0005]
    assert any('rounded to 1 nm' in n for n in fine['notes'])


# --- the GDS export ---------------------------------------------------------------------------------------------------

def test_the_default_export_is_on_1_nm(tmp_path):
    out = gds_export.write_gds(_design(), {'ground_as_metal': False}, tmp_path / 'x.gds')
    lib, pts = _pad_points(out['path'])
    assert lib.precision == pytest.approx(1e-9) and out['grid_um'] == [0.001]
    assert pts[:, 0].max() == pytest.approx(100.003, abs=1e-9) and pts[:, 1].max() == pytest.approx(50.002, abs=1e-9)


def test_the_two_step_default_snaps_to_5_nm_then_writes_on_1_nm(tmp_path):
    out = gds_export.write_gds(_design([0.005, 0.001]), {'ground_as_metal': False}, tmp_path / 'x.gds')
    lib, pts = _pad_points(out['path'])
    assert lib.precision == pytest.approx(1e-9) and out['grid_um'] == [0.005, 0.001]  # the fine step is the unit
    # 100.0034 -> 100.005 and 50.0021 -> 50.0 on 5 nm (1 nm alone would give 100.003 and 50.002)
    assert pts[:, 0].max() == pytest.approx(100.005, abs=1e-9) and pts[:, 1].max() == pytest.approx(50.0, abs=1e-9)
    assert np.allclose(np.round(pts / 0.005) * 0.005, pts, atol=1e-9)


def test_custom_two_step_values(tmp_path):
    out = gds_export.write_gds(_design([0.004, 0.002]), {'ground_as_metal': False}, tmp_path / 'x.gds')
    lib, pts = _pad_points(out['path'])
    assert lib.precision == pytest.approx(2e-9)
    # 100.0034 / 0.004 = 25000.85 -> 100.004 and 50.0021 / 0.004 = 12500.525 -> 50.004 (2 nm alone: 50.002)
    assert pts[:, 0].max() == pytest.approx(100.004, abs=1e-9) and pts[:, 1].max() == pytest.approx(50.004, abs=1e-9)
    assert np.allclose(np.round(pts / 0.004) * 0.004, pts, atol=1e-9)


def test_hole_cuts_go_on_the_fine_step(tmp_path):
    from backend.services.geometry_export import compute_ground
    d = _design([0.01, 0.002])
    d['shapes'][0]['subtract'] = True
    d['ground'] = compute_ground(d['chips'], d['shapes'])
    lib, pts = _pad_points(gds_export.write_gds(d, {'ground_as_metal': True}, tmp_path / 'x.gds')['path'])
    assert lib.precision == pytest.approx(2e-9)
    assert np.allclose(np.round(pts / 0.002) * 0.002, pts, atol=1e-9)


def test_a_grid_the_export_cannot_use_is_an_export_error(tmp_path):
    with pytest.raises(gds_export.GdsExportError, match='whole multiple'):
        gds_export.write_gds(_design([0.005, 0.002]), {}, tmp_path / 'x.gds')


# --- Simulate's geometry ----------------------------------------------------------------------------------------------

def test_simulate_snaps_the_design_with_its_grid_before_anything_is_built():
    pad = lambda d: np.array(d['shapes'][0]['polygons'][0][0])  # noqa: E731
    assert pad(design_loader.for_build(_design()))[:, 0].max() == pytest.approx(0.100003, abs=1e-12)
    two = design_loader.for_build(_design([0.005, 0.001]))
    assert pad(two)[:, 0].max() == pytest.approx(0.100005, abs=1e-12) and pad(two)[:, 1].max() == pytest.approx(0.05)
    assert two['gds_grid_um'] == [0.005, 0.001]


def test_the_mesh_spec_cuts_on_the_designs_unit(tmp_path):
    from backend.services.mesh import mesher
    assert mesher.grid_of({}) == mesher.GRID_UM and mesher.grid_of({'grid_um': 0.0005}) == 0.0005
    # cutting a body on 0.5 nm keeps a half-nanometer edge that 1 nm would move
    import shapely
    body = shapely.box(0, 0, 10.0005, 5)
    rule = {'polygon': {'exterior': [[5, -1], [20, -1], [20, 6], [5, 6]], 'holes': []}, 'mesh_um': 1}
    rest, pieces = mesher.split_body([body], [rule], 0.0005)
    assert pieces[0][1].bounds[2] == pytest.approx(10.0005)


# --- an imported half-nanometer design --------------------------------------------------------------------------------

def _half_nm_doc():
    shapes = json.dumps({'shapes': [{'role': '1/0', 'polygons': [[[[-10, -5], [10.0005, -5], [10.0005, 5.0005],
                                                                     [-10, 5.0005]]]]}]})
    return {'tool': 'metal', 'name': 'imported', 'chip': {'size_x': 1, 'size_y': 1}, 'gds_grid_um': [0.0005],
            'instances': [{'id': 'part', 'component': imported_polygons.METAL_NAME, 'params': {'shapes': shapes},
                           'x': 0, 'y': 0}], 'connections': []}


def test_an_imported_half_nanometer_design_keeps_its_unit_through_build_export_and_simulate(tmp_path):
    out = em.build(_half_nm_doc())
    assert out['ok'] and out['errors'] == {}
    design = out['design']
    assert design['gds_grid_um'] == [0.0005]  # from the Metal design's metadata
    assert "design.metadata['qudes_gds_grid_um'] = [0.0005]" in out['script']
    metal = [s for s in design['shapes'] if not s['subtract'] and not s['helper']]
    xs = {round(x * 1000, 4) for s in metal for p in s['polygons'] for x, _ in p[0]}
    assert 10.0005 in xs
    # Simulate's geometry and the GDS keep the half nanometer
    snapped = design_loader.for_build(design)
    assert 10.0005 in {round(x * 1000, 4) for s in snapped['shapes'] if not s['subtract'] and not s['helper']
                       for p in s['polygons'] for x, _ in p[0]}
    written = gds_export.write_gds(design, {'ground_as_metal': False}, tmp_path / 'x.gds')
    lib, pts = _pad_points(written['path'])
    assert lib.precision == pytest.approx(5e-10) and written['grid_um'] == [0.0005]
    assert pts[:, 0].max() == pytest.approx(10.0005, abs=1e-9) and pts[:, 1].max() == pytest.approx(5.0005, abs=1e-9)


# --- the DRC's design GDS ---------------------------------------------------------------------------------------------

def test_the_drc_writes_the_design_on_its_grid():
    dmap = {'layers': {'1': {'shapes': '1/0'}}, 'center_on_chip': False}
    layout, cell, _ = drc_design.build_layout(_design(), dmap)
    assert layout.dbu == 0.001 and db.Region(cell.begin_shapes_rec(layout.layer(1, 0))).bbox().right == 100_003
    coarse, _, _ = drc_design.build_layout(_design([0.005, 0.001]), dmap, dbu_um=0.005)
    fine, cell = drc_design.regrid(coarse, 0.001)
    assert fine.dbu == 0.001 and db.Region(cell.begin_shapes_rec(fine.layer(1, 0))).bbox().right == 100_005
    assert drc_design.gds_name(0.001) == 'design_1nm.gds' and drc_design.gds_name(0.0005) == 'design_0p5nm.gds'
