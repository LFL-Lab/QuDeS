"""Palace's field output to one compact file the Results page shows.

The file is shipped in the bundle as qudes_palace_fields.py. The runner calls it after the last solve, on the cluster
or on this computer, so only the small file has to come back. It imports nothing from the app and needs only numpy.

Palace writes the saved fields as ParaView data: ``postpro/paraview/<problem>/Cycle<k>/proc<rank>.vtu``, and the
boundary fields in ``postpro/paraview/<problem>_boundary/``. The format is MFEM's VTU 2.2, with each array inline in
base64 (a 4-byte length, then the raw little-endian data) and with every cell's own second-order nodes.

This module keeps the cells' corners only and merges the corners the cells and the ranks share. A field that jumps
across a material face is averaged there, which is fine because the output is for looking at. It stores, per cycle (a
mode, a frequency, a terminal), the magnitude of each field at every vertex::

    view/fields.npz
      meta                 JSON: {'problem', 'cycles': [{'index', 'timestep', 'label'}], 'volume': [quantities],
                           'boundary': [quantities], 'indicator': bool}
      vol_xyz, vol_tets, vol_attr      the volume mesh (um, corners, Palace's attribute = the mesh's 3D tag)
      bnd_xyz, bnd_tris, bnd_attr      the boundary faces Palace wrote fields on (attribute = the 2D tag)
      vol_<q>_<k>, bnd_<q>_<k>         float32 per vertex: quantity q of cycle k (|E|, |B| of the complex vectors, the
                                       energy densities as they are)
      vol_indicator                    Palace's error indicator per volume element, when it wrote one

The values are Palace's, not redimensionalized. They are relative, which is what a picture of a mode or a sweep point
needs.
"""
from __future__ import annotations

import base64
import json
import re
from pathlib import Path

VECTORS = ('E', 'B', 'S', 'J_s')        # complex vectors (real and imaginary parts): their magnitude
SCALARS = ('U_e', 'U_m', 'Q_s', 'V')    # scalars (a complex one: its magnitude)
LABEL = {'E': '|E|', 'B': '|B|', 'S': '|S| (Poynting)', 'J_s': '|J_s| (surface current)', 'U_e': 'electric energy density',
         'U_m': 'magnetic energy density', 'Q_s': 'surface charge', 'V': 'potential'}
CORNERS = {10: 4, 24: 4, 71: 4, 5: 3, 22: 3, 69: 3}   # VTK cell type -> corners first in its node list
DTYPES = {'Float32': '<f4', 'Float64': '<f8', 'Int32': '<i4', 'Int64': '<i8', 'UInt8': 'u1', 'UInt32': '<u4'}
FIELDS_NAME = 'fields.npz'

# Vertices closer than this fraction of the model's largest extent are one vertex when the pieces are merged.
MERGE_TOLERANCE = 1e-9
_MIN_EXTENT = 1e-30  # floor on the model extent, so a degenerate point set does not divide by zero

_VTU_ELEMENT = re.compile(
    r'<(/?)(PointData|CellData)\b[^>]*>|<DataArray([^>]*?)/>|<DataArray([^>]*)>(.*?)</DataArray>', re.S)
_XML_ATTRIBUTE = re.compile(r'(\w+)="([^"]*)"')


class FieldsError(RuntimeError):
    """Palace's field output is missing or cannot be read."""


def _array_bytes(attrs: dict, body: str | None, appended: bytes, path: Path) -> bytes:
    """The raw bytes of one DataArray, appended or inline base64, without the 4-byte length header."""
    import numpy as np

    if attrs.get('format') == 'appended':
        offset = int(attrs['offset'])
        length = int(np.frombuffer(appended[offset:offset + 4], '<u4')[0])
        return appended[offset + 4:offset + 4 + length]
    if attrs.get('format') == 'binary':
        encoded = re.sub(r'\s+', '', body or '')
        # The first 8 base64 characters hold the 4-byte length.
        length = int(np.frombuffer(base64.b64decode(encoded[:8]), '<u4')[0])
        return base64.b64decode(encoded[8:])[:length]
    raise FieldsError(f'{Path(path).name}: only binary / appended VTU data is read')


def read_vtu(path: Path) -> dict:
    """The arrays of one MFEM .vtu file.

    Returns
    -------
    dict
        ``{'Points', 'connectivity', 'offsets', 'types', <point and cell data>}``, plus ``'point_data'`` and
        ``'cell_data'``, the names of each kind.

    Raises
    ------
    FieldsError
        When an array is neither binary nor appended.
    """
    import numpy as np

    raw = Path(path).read_bytes()
    cut = raw.find(b'<AppendedData')
    head = raw[:cut if cut >= 0 else len(raw)].decode('ascii', errors='replace')
    appended = b''
    if cut >= 0:
        # Raw bytes after '_': each array is a 4-byte length and its data, at the tag's offset.
        appended = raw[raw.index(b'_', cut) + 1:]
    arrays: dict = {'point_data': [], 'cell_data': []}
    section = None
    for match in _VTU_ELEMENT.finditer(head):
        if match.group(2):
            section = None if match.group(1) else match.group(2)
            continue
        attrs = dict(_XML_ATTRIBUTE.findall(match.group(3) or match.group(4)))
        data = _array_bytes(attrs, match.group(5), appended, path)
        values = np.frombuffer(data, DTYPES[attrs['type']])
        components = int(attrs.get('NumberOfComponents') or 1)
        name = attrs.get('Name') or 'Points'
        arrays[name] = values.reshape(-1, components) if components > 1 else values
        if section == 'PointData':
            arrays['point_data'].append(name)
        elif section == 'CellData':
            arrays['cell_data'].append(name)
    return arrays


def corners(piece: dict):
    """The corner nodes of the cells of the one cell kind the piece has most of.

    That is tetrahedra in the volume and triangles on the boundary.

    Returns
    -------
    tuple of (ndarray, ndarray)
        The corner node index per cell, shape (M, k), and the rows of the cells kept.

    Raises
    ------
    FieldsError
        When the piece has no cell kind in ``CORNERS``.
    """
    import numpy as np

    types = piece['types']
    offsets = piece['offsets'].astype(np.int64)
    connectivity = piece['connectivity'].astype(np.int64)
    known = [cell_type for cell_type in np.unique(types) if int(cell_type) in CORNERS]
    if not known:
        raise FieldsError(f'no cell kind this reads: VTK types {sorted(set(types.tolist()))}')
    kind = max(known, key=lambda cell_type: int((types == cell_type).sum()))
    rows = np.where(types == kind)[0]
    starts = np.concatenate([[0], offsets[:-1]])[rows]
    n_corners = CORNERS[int(kind)]
    return connectivity[starts[:, None] + np.arange(n_corners)[None, :]], rows


def read_cycle(folder: Path) -> dict:
    """One cycle of one data set (every proc*.vtu of a Cycle folder), merged.

    Returns
    -------
    dict
        ``{'xyz', 'cells', 'attr', 'point': {name: values per merged vertex}, 'cell': {name: values per cell}}``.
        Point data of a vertex shared by several cells or ranks is their average.

    Raises
    ------
    FieldsError
        When the folder has no proc*.vtu.
    """
    import numpy as np

    pieces = sorted(Path(folder).glob('proc*.vtu'))
    if not pieces:
        raise FieldsError(f'no proc*.vtu in {folder}')
    xyz, cells, attributes, point, cell, offset = [], [], [], {}, {}, 0
    for piece_path in pieces:
        piece = read_vtu(piece_path)
        corner_index, rows = corners(piece)
        used = np.unique(corner_index)
        remap = np.full(len(piece['Points']), -1, np.int64)
        remap[used] = np.arange(len(used)) + offset
        xyz.append(piece['Points'][used].astype(np.float64))
        cells.append(remap[corner_index])
        if 'attribute' in piece:
            attributes.append(piece['attribute'][rows])
        else:
            attributes.append(np.zeros(len(rows), np.int32))
        for name in piece['point_data']:
            point.setdefault(name, []).append(piece[name][used])
        for name in piece['cell_data']:
            if name != 'attribute':
                cell.setdefault(name, []).append(piece[name][rows])
        offset += len(used)
    xyz = np.concatenate(xyz)
    extent = max(float(np.ptp(xyz, axis=0).max()), _MIN_EXTENT)
    key = np.round(xyz / (extent * MERGE_TOLERANCE)).astype(np.int64)
    _, first, inverse = np.unique(key, axis=0, return_index=True, return_inverse=True)
    inverse = inverse.reshape(-1)
    count = np.bincount(inverse, minlength=len(first)).astype(np.float64)

    def merged(values):
        """The average of each merged vertex's values."""
        stacked = np.concatenate(values).astype(np.float64)
        total = np.zeros((len(first),) + stacked.shape[1:])
        np.add.at(total, inverse, stacked)
        return total / count.reshape((-1,) + (1,) * (stacked.ndim - 1))

    return {'xyz': xyz[first], 'cells': inverse[np.concatenate(cells)],
            'attr': np.concatenate(attributes).astype(np.int32),
            'point': {name: merged(values) for name, values in point.items()},
            'cell': {name: np.concatenate(values) for name, values in cell.items()}}


def magnitudes(point: dict) -> dict:
    """Quantity to value per vertex.

    A complex vector gives ``|v_real + i v_imag|``. A complex scalar gives its modulus, and a real scalar is kept as
    it is.
    """
    import numpy as np

    values = {}
    for quantity in VECTORS + SCALARS:
        real = point.get(f'{quantity}_real', point.get(quantity))
        imag = point.get(f'{quantity}_imag')
        if real is None:
            continue
        if quantity not in VECTORS and imag is None:
            values[quantity] = np.asarray(real)
            continue
        squared = np.asarray(real) ** 2 + (np.asarray(imag) ** 2 if imag is not None else 0.0)
        if squared.ndim > 1:
            squared = squared.sum(axis=1)
        values[quantity] = np.sqrt(squared)
    return values


def cycles_of(dataset: Path) -> list[tuple[Path, float]]:
    """The Cycle folders of a data set with their time steps, in the order of the .pvd.

    The time step is a mode's index, a frequency, and so on. Without a .pvd the Cycle folders are numbered 0, 1, ...
    """
    pvd = next(iter(sorted(Path(dataset).glob('*.pvd'))), None)
    if pvd is None:
        return [(path, float(index)) for index, path in enumerate(sorted(Path(dataset).glob('Cycle*')))]
    entries = re.findall(r'timestep="([^"]+)"[^>]*file="([^"]+)"', pvd.read_text())
    return [(Path(dataset) / file.replace('/data.pvtu', '').replace('data.pvtu', ''), float(timestep))
            for timestep, file in entries]


def label(problem: str, timestep: float, index: int, saved: list[float] | None) -> str:
    """The Results page's name of a cycle: 'mode 1', '5.2 GHz', 'terminal 2' or 'step 3'.

    A driven cycle takes its frequency from ``saved`` when that list covers it, else from its time step.
    """
    if problem == 'eigenmode':
        return f'mode {index + 1}'
    if problem == 'driven':
        freq = saved[index] if saved and index < len(saved) else timestep
        return f'{freq:g} GHz'
    if problem == 'electrostatic':
        return f'terminal {index + 1}'
    return f'step {index + 1}'


def _is_indicator_only(cycle: dict) -> bool:
    """Whether a cycle holds only Palace's error indicator (no E or V field)."""
    if 'Indicator' not in cycle['cell']:
        return False
    return not any(name.startswith('E') or name.startswith('V') for name in cycle['point'])


def _add_boundary(boundary: Path, n_cycles: int, arrays: dict, meta: dict) -> None:
    """Add the boundary mesh and the boundary fields of the first ``n_cycles`` cycles."""
    import numpy as np

    for index, (cycle_folder, _step) in enumerate(cycles_of(boundary)[:n_cycles]):
        cycle = read_cycle(cycle_folder)
        if index == 0:
            arrays.update(bnd_xyz=cycle['xyz'].astype(np.float32), bnd_tris=cycle['cells'].astype(np.int32),
                          bnd_attr=cycle['attr'])
        for quantity, values in magnitudes(cycle['point']).items():
            arrays[f'bnd_{quantity}_{index}'] = values.astype(np.float32)
            if quantity not in meta['boundary']:
                meta['boundary'].append(quantity)


def export(post: Path, out: Path, saved_freqs: list[float] | None = None) -> dict:
    """Write ``out/fields.npz`` from Palace's ParaView output in ``post``.

    Parameters
    ----------
    post : Path
        Palace's output folder (``postpro``).
    out : Path
        The folder fields.npz is written to.
    saved_freqs : list of float, optional
        The saved frequencies of a driven run in GHz, for the cycle labels.

    Returns
    -------
    dict
        The file's meta.

    Raises
    ------
    FieldsError
        When there is no ParaView output or no saved field.
    """
    import numpy as np

    base = Path(post) / 'paraview'
    datasets = []
    if base.is_dir():
        datasets = [path for path in sorted(base.glob('*')) if path.is_dir() and not path.name.endswith('_boundary')]
    if not datasets:
        raise FieldsError(f'Palace wrote no ParaView fields in {base} (save a mode / a frequency to get them)')
    volume = datasets[0]
    problem = volume.name
    arrays: dict = {}
    meta: dict = {'problem': problem, 'cycles': [], 'volume': [], 'boundary': [], 'indicator': False}
    geometry = None
    for cycle_folder, step in cycles_of(volume):
        cycle = read_cycle(cycle_folder)
        if _is_indicator_only(cycle):
            if geometry is not None and len(cycle['cell']['Indicator']) == len(geometry):
                arrays['vol_indicator'] = cycle['cell']['Indicator'].astype(np.float32)
                meta['indicator'] = True
            continue
        if geometry is None:
            geometry = cycle['cells']
            arrays.update(vol_xyz=cycle['xyz'].astype(np.float32), vol_tets=cycle['cells'].astype(np.int32),
                          vol_attr=cycle['attr'])
        index = len(meta['cycles'])
        for quantity, values in magnitudes(cycle['point']).items():
            arrays[f'vol_{quantity}_{index}'] = values.astype(np.float32)
            if quantity not in meta['volume']:
                meta['volume'].append(quantity)
        meta['cycles'].append({'index': index, 'timestep': step, 'label': label(problem, step, index, saved_freqs)})
    boundary = base / f'{problem}_boundary'
    if boundary.is_dir():
        _add_boundary(boundary, len(meta['cycles']), arrays, meta)
    if not meta['cycles']:
        raise FieldsError(f'no saved field in {volume}')
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out / FIELDS_NAME, meta=np.array(json.dumps(meta)), **arrays)
    return meta
