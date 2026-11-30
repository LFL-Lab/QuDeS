"""The Mesh page's vacuum box is the Ansys build's: spec.domain_of + mesher.vacuum_box against
ansys_build.Builder.draw_substrate_and_box / draw_stack on the fake AEDT, for the same design and settings - so the two
cannot drift apart.

Rules:
- the substrate's footprint is the chip box (the first chip's bounds, the design's without chips) in the GDS's
  coordinates (the design shifted by the export's offset_um, as AEDT imports it), not the metal's bounding box
- the vacuum box is that box grown by the Model & GDS tab's margin_x / margin_y (the single margin_xy when they are absent), from
  the substrate bottom - vacuum_below to the chip top (z = 0) + vacuum_above; no padding of its own
- a stack: the outline around every chip plus the margins, from the lowest chip bottom - vacuum_below to the highest chip
  top + vacuum_above
"""
import pytest
from fake_aedt import FakeApp, make_builder

from backend.services.geometry_export import compute_ground
from backend.services.mesh import mesher
from backend.services.mesh import spec as ms
from backend.tests.unit import stack_case as sc

LAYERS = [{'key': '1', 'layer': 1, 'include': True, 'name': 'metal', 'model': 'sheet', 'elevation': 0, 'thickness': 0,
           'material': 'pec'}]


def _sq(x0, y0, x1, y1):
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]


def chip(bounds, units='mm', pad=None, design_bounds=None):
    """A chip with a pad in a pocket (the metal well inside the chip: its bounding box is not the chip box)."""
    x0, y0, x1, y1 = bounds
    cx, cy, w = (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 10
    px0, py0, px1, py1 = pad or (cx - w, cy - w, cx + w, cy + w)
    shapes = [{'id': 0, 'component': 'Q1', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [_sq(px0, py0, px1, py1)], 'lines': []},
              {'id': 1, 'component': 'Q1', 'element': 'pocket', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': True, 'helper': False, 'polygons': [_sq(px0 - w, py0 - w, px1 + w, py1 + w)], 'lines': []}]
    chips = [{'name': 'main', 'bounds': list(bounds)}]
    # only the pocket's ground ring: the metal's bounding box stays well inside the chip
    ground = compute_ground([{'name': 'main', 'bounds': [px0 - 2 * w, py0 - 2 * w, px1 + 2 * w, py1 + 2 * w]}], shapes)
    return {'units': units, 'bounds': list(design_bounds or bounds), 'chips': chips, 'layers': [1], 'shapes': shapes,
            'ground': ground, 'components': []}


def model(**over):
    m = {'project_name': 'box', 'substrate_thickness': 300, 'substrate_material': 'silicon',
         'substrate_permittivity': 11.45, 'margin_x': 100, 'margin_y': 50, 'vacuum_below': 400, 'vacuum_above': 700,
         'layers': LAYERS, 'junctions': []}
    m.update(over)
    return {k: v for k, v in m.items() if v is not None}


def ansys_box(design, mdl, summary) -> tuple[list[float], list[float]]:
    """(the vacuum box [x0, y0, z0, x1, y1, z1], the bottom substrate's box) the Ansys build draws, in um."""
    b, _ = make_builder(model=mdl, design=design, gds=summary)
    app = FakeApp()
    geo = b.draw_substrate_and_box(app, with_box=True)
    sub = app.modeler[geo['substrate']].bounding_box
    return [round(v * 1000.0, 6) for v in geo['box_bounds']], [round(v * 1000.0, 6) for v in sub]


def _spec(design, mdl, tmp_path):
    return ms.build(design, {'model': mdl}, str(tmp_path / ms.GDS_NAME))


CASES = {
    'centered chip': (chip((-1.0, -1.0, 1.0, 1.0)), model()),
    'off-center chip (offset_um)': (chip((0.5, 2.0, 3.5, 4.0)), model()),
    'design bounds wider than the chip': (chip((0.0, 0.0, 2.0, 1.0), design_bounds=(-1.0, -1.0, 3.0, 2.0)), model()),
    'um units': (chip((0.0, 0.0, 800.0, 600.0), units='um'), model()),
    'single margin_xy': (chip((-1.0, -1.0, 1.0, 1.0)), model(margin_x=None, margin_y=None, margin_xy=250)),
    'margins 0': (chip((-1.0, -0.5, 1.0, 0.5)), model(margin_x=0, margin_y=0)),
}


@pytest.mark.parametrize('name', list(CASES))
def test_the_mesh_box_is_the_ansys_box(name, tmp_path):
    design, mdl = CASES[name]
    spec, summary = _spec(design, mdl, tmp_path)
    box, substrate = ansys_box(design, mdl, summary)
    assert mesher.vacuum_box(spec) == pytest.approx(box)
    dom = mesher.domain(spec)
    assert dom['footprint'] == pytest.approx([substrate[0], substrate[1], substrate[3], substrate[4]])
    assert [-dom['substrate_thickness_um'], 0.0] == pytest.approx([substrate[2], substrate[5]])


def test_the_box_is_the_chip_box_plus_the_margins_not_the_metal(tmp_path):
    spec, summary = _spec(*CASES['off-center chip (offset_um)'], tmp_path)
    ox, oy = summary['offset_um']
    assert (ox, oy) == (-2000.0, -3000.0)  # the chip centered on the origin
    assert spec['domain']['chip_bounds_um'] == [-1500.0, -1000.0, 1500.0, 1000.0]
    x0, y0, x1, y1 = spec['domain']['metal_bounds_um']
    assert x0 > -1500 and x1 < 1500 and y0 > -1000 and y1 < 1000  # the metal sits well inside the chip
    assert mesher.vacuum_box(spec) == [-1600.0, -1050.0, -300.0 - 400.0, 1600.0, 1050.0, 700.0]
    single, _ = _spec(*CASES['single margin_xy'], tmp_path)
    assert single['domain']['margin_um'] == [250.0, 250.0]
    bare, _ = _spec(*CASES['margins 0'], tmp_path)
    assert mesher.domain(bare)['box'] == mesher.domain(bare)['footprint'] == [-1000.0, -500.0, 1000.0, 500.0]


def _stack_model(**over):
    return model(layers=sc.layer_rows(), substrate_loss_tangent=1e-7, vacuum_below=300, vacuum_above=400, **over)


@pytest.mark.parametrize('margins', [{}, {'margin_x': 0, 'margin_y': 0}, {'margin_x': None, 'margin_y': None,
                                                                              'margin_xy': 75}])
def test_a_stacks_mesh_box_is_the_ansys_box(margins, tmp_path):
    design, mdl = sc.merged(), _stack_model(**margins)
    spec, summary = _spec(design, mdl, tmp_path)
    box, _ = ansys_box(design, mdl, summary)
    assert mesher.vacuum_box(spec) == pytest.approx(box)
    if not margins:  # the outline around both chips (2 mm and 1.6 mm, shifted 0.2 mm), 300 um below, 400 um above
        assert box == [-1100.0, -1050.0, -800.0, 1100.0, 1050.0, 912.3]


def test_a_stack_is_not_meshed_here_and_says_so(tmp_path):
    """Meshwell meshes one chip: a stack's spec still describes it, but the mesher refuses it with a clear message (the
    same words the Mesh page's job and the Palace bundle give before they start)."""
    spec, _ = _spec(sc.merged(), _stack_model(), tmp_path)
    assert spec['stack']['blocks'] and 'mesher' not in spec['mesh']
    with pytest.raises(mesher.MeshRunError, match='A chip stack cannot be meshed here'):
        mesher.build_mesh(spec, {}, tmp_path / 'mesh.msh')
    assert ms.STACK_REFUSED == mesher.STACK_REFUSED
