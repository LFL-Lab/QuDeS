"""Palace's field output for the Results page (services/palace/fields.py, results_view.py, runner.views).

- MFEM's VTU 2.2 is read: inline base64 arrays (a 4-byte length, then the data) and raw appended ones (at their offset)
- the cells' corners are kept, the corners the cells and the ranks share merged (their values averaged), and each
  cycle stores |E| of the complex vector per vertex; the error-indicator cycle becomes vol_indicator
- the results folder is found from the bundle, its results/ or a results.json; boundary attributes are named by the
  mesh's groups (one it has not: a face Palace added); surfaces and sections carry the values
"""
from __future__ import annotations

import base64
import json

import numpy as np
import pytest

from backend.services.palace import fields, results_view


def _inline(arr):
    raw = np.ascontiguousarray(arr).tobytes()
    return base64.b64encode(np.array([len(raw)], '<u4').tobytes()).decode() + base64.b64encode(raw).decode()


def write_vtu(path, points, cells, vtk_type, attr, point_data, cell_data=None):
    """An MFEM-style VTU: geometry inline (binary), point data appended raw."""
    k = cells.shape[1]
    conn = cells.reshape(-1).astype('<i4')
    offsets = (np.arange(1, len(cells) + 1) * k).astype('<i4')
    types = np.full(len(cells), vtk_type, 'u1')
    tags, blob = [], b''
    for name, arr in point_data.items():
        arr = np.ascontiguousarray(arr, '<f4')
        comps = arr.shape[1] if arr.ndim > 1 else 1
        tags.append(f'<DataArray type="Float32" Name="{name}" NumberOfComponents="{comps}" format="appended" offset="{len(blob)}" />')
        blob += np.array([arr.nbytes], '<u4').tobytes() + arr.tobytes()
    cd = ''.join(f'<DataArray type="Float32" Name="{n}" format="binary">{_inline(np.asarray(v, "<f4"))}</DataArray>'
                 for n, v in (cell_data or {}).items())
    head = (f'<?xml version="1.0"?>\n<VTKFile type="UnstructuredGrid" version="2.2" byte_order="LittleEndian">\n'
            f'<UnstructuredGrid>\n<Piece NumberOfPoints="{len(points)}" NumberOfCells="{len(cells)}">\n<Points>\n'
            f'<DataArray type="Float32" NumberOfComponents="3" format="binary">{_inline(points.astype("<f4"))}</DataArray>\n'
            f'</Points>\n<Cells>\n<DataArray type="Int32" Name="connectivity" format="binary">{_inline(conn)}</DataArray>\n'
            f'<DataArray type="Int32" Name="offsets" format="binary">{_inline(offsets)}</DataArray>\n'
            f'<DataArray type="UInt8" Name="types" format="binary">{_inline(types)}</DataArray>\n</Cells>\n'
            f'<CellData Scalars="attribute">\n<DataArray type="Int32" Name="attribute" format="binary">'
            f'{_inline(np.asarray(attr, "<i4"))}</DataArray>\n{cd}</CellData>\n<PointData >\n' + '\n'.join(tags) +
            '\n</PointData>\n</Piece>\n</UnstructuredGrid>\n<AppendedData encoding="raw">\n _')
    path.write_bytes(head.encode() + blob + b'\n</AppendedData>\n</VTKFile>\n')


TET_A = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], float)
TET_B = np.array([[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 1]], float)  # shares a face with TET_A


def palace_output(post):
    """Two ranks, one tetrahedron each (linear, VTK 10), two modes and the indicator cycle; a boundary data set."""
    vol, bnd = post / 'paraview' / 'eigenmode', post / 'paraview' / 'eigenmode_boundary'
    steps = []
    for k in range(2):
        c = vol / f'Cycle{k + 1:06d}'
        c.mkdir(parents=True)
        for rank, pts in enumerate((TET_A, TET_B)):
            e_re = np.tile([[3.0 * (k + 1), 0, 0]], (4, 1))
            e_im = np.tile([[0, 4.0 * (k + 1), 0]], (4, 1)) * (1 + rank)  # rank 1 twice the imaginary part
            write_vtu(c / f'proc{rank:06d}.vtu', pts, np.array([[0, 1, 2, 3]]), 10, [6 + rank],
                      {'E_real': e_re, 'E_imag': e_im, 'U_e': np.full(4, 1.0 + rank)})
        steps.append(f'<DataSet timestep="{k}" group="" part="0" file="Cycle{k + 1:06d}/data.pvtu" name="mesh"/>')
    c = vol / 'Cycle000003'
    c.mkdir()
    for rank, pts in enumerate((TET_A, TET_B)):
        write_vtu(c / f'proc{rank:06d}.vtu', pts, np.array([[0, 1, 2, 3]]), 10, [6 + rank], {}, {'Indicator': [0.1 * (rank + 1)]})
    steps.append('<DataSet timestep="99" group="" part="0" file="Cycle000003/data.pvtu" name="mesh"/>')
    (vol / 'eigenmode.pvd').write_text('<Collection>' + ''.join(steps) + '</Collection>')
    for k in range(2):
        c = bnd / f'Cycle{k + 1:06d}'
        c.mkdir(parents=True)
        write_vtu(c / 'proc000000.vtu', TET_A[:3], np.array([[0, 1, 2]]), 5, [1], {'J_s_real': np.ones((3, 3)) * (k + 1)})
    return post


def test_mfem_s_vtu_is_read_inline_and_appended(tmp_path):
    post = palace_output(tmp_path / 'postpro')
    d = fields.read_vtu(post / 'paraview' / 'eigenmode' / 'Cycle000001' / 'proc000000.vtu')
    assert d['Points'].shape == (4, 3) and list(d['types']) == [10] and list(d['attribute']) == [6]
    assert d['point_data'] == ['E_real', 'E_imag', 'U_e'] and d['E_real'].shape == (4, 3) and d['E_real'][0, 0] == 3.0


def test_the_fields_are_merged_per_vertex_and_stored_per_cycle(tmp_path):
    post = palace_output(tmp_path / 'postpro')
    meta = fields.export(post, tmp_path / 'view')
    assert [c['label'] for c in meta['cycles']] == ['mode 1', 'mode 2'] and meta['indicator']
    assert meta['volume'] == ['E', 'U_e'] and meta['boundary'] == ['J_s']
    d = np.load(tmp_path / 'view' / fields.FIELDS_NAME)
    assert d['vol_xyz'].shape == (5, 3) and d['vol_tets'].shape == (2, 4) and list(d['vol_attr']) == [6, 7]
    e = d['vol_E_0']
    corner = int(np.where((d['vol_xyz'] == [0, 0, 0]).all(axis=1))[0][0])  # only rank 0's: |3 + 4i| = 5
    shared = int(np.where((d['vol_xyz'] == [1, 0, 0]).all(axis=1))[0][0])  # both ranks' |E| vectors averaged
    assert e[corner] == pytest.approx(5.0) and e[shared] == pytest.approx(np.hypot(3, 6))
    assert d['vol_E_1'][corner] == pytest.approx(10.0)
    assert list(d['vol_indicator']) == pytest.approx([0.1, 0.2])
    assert d['bnd_J_s_1'] == pytest.approx(np.full(3, 2 * np.sqrt(3)))
    with pytest.raises(fields.FieldsError, match='no ParaView fields'):
        fields.export(tmp_path / 'nothing', tmp_path / 'v2')
    assert fields.label('driven', 0.0, 1, [4.0, 4.5]) == '4.5 GHz'


def test_the_results_folder_its_surfaces_and_sections(tmp_path):
    bundle = tmp_path / 'chip_palace'
    res = bundle / 'results'
    (res / 'view').mkdir(parents=True)
    (res / 'results.json').write_text(json.dumps({'kind': 'eigenmode', 'modes': []}))
    (res / 'mesh_tags.json').write_text(json.dumps({'conductor_Q': [1, 2], 'substrate': [6, 3], 'vacuum': [7, 3]}))
    fields.export(palace_output(tmp_path / 'postpro'), res / 'view')
    assert results_view.folder_of(bundle) == res and results_view.folder_of(res / 'results.json') == res
    s = results_view.summary(bundle)
    assert s['kind'] == 'eigenmode' and s['fields'] and not s['mesh']
    with pytest.raises(results_view.ResultsViewError, match='no mesh view'):
        results_view.mesh(bundle)
    fd = results_view.field_data(bundle)
    info = fd.info()
    assert info['boundary_groups'] == [{'name': 'conductor_Q', 'attribute': 1, 'faces': 1}]
    assert [g['name'] for g in info['volume_groups']] == ['substrate', 'vacuum']
    assert info['ranges']['E'][1] == pytest.approx(np.hypot(6, 16)) and info['ranges']['indicator'] == pytest.approx([0.1, 0.2])
    assert fd.name(2, 109) == 'material interface 109 (Palace)'
    surf = fd.surface(1, 'J_s', ['conductor_Q'])['groups']['conductor_Q']
    assert np.frombuffer(base64.b64decode(surf['values']), np.float32) == pytest.approx(np.full(3, 2 * np.sqrt(3)))
    sec = fd.section(0, 'E', 'z', 0.25)
    vals = np.frombuffer(base64.b64decode(sec['values']), np.float32)
    assert sec['cells'] > 0 and len(vals) == 3 * sec['cells'] and vals.min() >= 5.0 - 1e-6
    ind = np.frombuffer(base64.b64decode(fd.section(0, 'indicator', 'z', 0.25)['values']), np.float32)
    assert {round(float(v), 6) for v in ind} <= {0.1, 0.2}
    with pytest.raises(results_view.ResultsViewError, match='No Palace results'):
        results_view.folder_of(tmp_path / 'empty')
