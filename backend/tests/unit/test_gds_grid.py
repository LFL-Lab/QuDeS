"""A design that sets no GDS grid is exported on 1 nm with a 1 nm database unit, whatever foundry it is made for (the
grid setting itself is in test_gds_grid_setting.py). And the foundry travels from the Design tab document into the design JSON (generated scripts, the Metal engine, a stack's
chips)."""
import json
import os
from pathlib import Path

import gdstk
import numpy as np
import pytest

from backend.services import gds_export
from backend.services.geometry_export import compute_ground
from backend.services.layout import common
from backend.services.layout import stack as stack_mod


@pytest.fixture(autouse=True)
def _example_foundry():
    folder = Path(os.environ['QUDES_FOUNDRIES'])
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / 'example.json'
    path.write_text(json.dumps({'label': 'Example', 'chip': {'size_x': 6, 'size_y': 6}}), encoding='utf-8')
    yield
    path.unlink(missing_ok=True)


def _design(foundry=None):
    # a pad whose corners are off every grid (mm): 100.0012, 50.0031 um ...
    pad = [[[-0.1000012, -0.0500031], [0.1000037, -0.0500031], [0.1000037, 0.0500044], [-0.1000012, 0.0500044],
            [-0.1000012, -0.0500031]]]
    shapes = [{'id': 0, 'component': 'P', 'element': 'pad', 'kind': 'poly', 'layer': 1, 'chip': 'main',
               'subtract': False, 'helper': False, 'polygons': [pad], 'lines': []}]
    chips = [{'name': 'main', 'bounds': [-1.0, -1.0, 1.0, 1.0]}]
    d = {'units': 'mm', 'bounds': [-1, -1, 1, 1], 'chips': chips, 'layers': [1], 'shapes': shapes,
         'ground': [], 'components': []}
    if foundry:
        d['foundry'] = foundry
    return d


def _pad_points(path):
    lib = gdstk.read_gds(path)
    return lib, np.concatenate([p.points for p in lib.top_level()[0].polygons if p.layer == 1])


@pytest.mark.parametrize('foundry', [None, 'none', 'example', 'unknown'], ids=['unnamed', 'none', 'profile', 'no-profile'])
def test_the_export_snaps_to_exactly_1_nm(tmp_path, foundry):
    out = gds_export.write_gds(_design(foundry), {'ground_as_metal': False}, tmp_path / 'x.gds')
    lib, pts = _pad_points(out['path'])
    assert lib.precision == pytest.approx(1e-9)
    assert np.allclose(np.round(pts / 0.001) * 0.001, pts, atol=1e-9)  # every vertex on the 1 nm grid
    assert pts[:, 0].max() == pytest.approx(100.004) and pts[:, 1].max() == pytest.approx(50.004)  # 100.0037, 50.0044
    assert pts[:, 0].min() == pytest.approx(-100.001) and pts[:, 1].min() == pytest.approx(-50.003)


def test_hole_cuts_of_a_ground_stay_on_the_1_nm_grid(tmp_path):
    d = _design('example')
    d['shapes'][0]['subtract'] = True
    d['ground'] = compute_ground(d['chips'], d['shapes'])
    out = gds_export.write_gds(d, {'ground_as_metal': True}, tmp_path / 'x.gds')
    lib, pts = _pad_points(out['path'])
    assert lib.precision == pytest.approx(1e-9)
    assert np.allclose(np.round(pts / 0.001) * 0.001, pts, atol=1e-9)
    assert sum(p.area() for p in lib.top_level()[0].polygons) == pytest.approx(4e6 - 200.0 * 100.0, rel=1e-6)


def test_generated_scripts_name_the_foundry_unless_it_is_none():
    doc = {'chip': {'size_x': 6, 'size_y': 6}}
    assert not any('QUDES_FOUNDRY' in ln for ln in common.chip_lines(doc))
    assert not any('QUDES_FOUNDRY' in ln for ln in common.chip_lines({**doc, 'foundry': 'none'}))
    assert any(ln.startswith("QUDES_FOUNDRY = 'example'") for ln in common.chip_lines({**doc, 'foundry': 'example'}))


def test_a_stack_chip_keeps_the_foundry():
    from backend.services.layout import document as docmod
    doc = docmod.normalize({'name': 't', 'chip': {'size_x': 5, 'size_y': 3}, 'instances': [], 'foundry': 'none',
                            'stack': [{'id': 'chip1', 'size_x': 5, 'size_y': 3, 'thickness': 0.5},
                                      {'id': 'chip2', 'size_x': 4, 'size_y': 2, 'thickness': 0.5, 'flipped': True, 'gap': 0.012}]})
    assert stack_mod.sub_doc(doc, 'chip1')['foundry'] == 'none'
    assert 'foundry' not in stack_mod.sub_doc({**doc, 'foundry': None}, 'chip1')
