"""What the Results page shows of a Palace job: its answer, its mesh and its saved fields.

The answer is results.json. The mesh is mesh.msh as the job left it (see ``mesh_kind``). The module works on the
folder a job's results were downloaded to (``<bundle>/results``) or ran in (the bundle folder of a local run), from the
files the runner wrote there (``runner.views``: view/mesh.npz and view/fields.npz). It needs only numpy.

The mesh is the Mesh page's viewer data (``mesh/view.py``): groups, their surfaces and sections. The fields come per
cycle (a mode, a frequency, a terminal) and per quantity (``|E|``, ``|B|``, energy densities, and on the boundary also ``|J_s|``),
in three forms:

- the boundary faces Palace wrote fields on, by the mesh group of their attribute (conductors, ports, the box's walls,
  the substrate's top), each with the value at its vertices;
- a section of the volumes through a plane, with the values interpolated on it;
- Palace's error indicator per element, as a section too ('indicator').
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from backend.services.file_cache import LoadCache
from backend.services.mesh import view
from backend.services.palace import fields as pf

_cache = LoadCache(3)  # the fields files looked at last

_FLOATS_PER_TRIANGLE = 9  # a section's triangles come as flat xyz triples, three corners each


class ResultsViewError(ValueError):
    """The job folder holds no such result."""


def _clean_path(path: str | Path) -> Path:
    """A path as typed or pasted: surrounding whitespace and quotes removed, ``~`` expanded."""
    return Path(str(path).strip().strip('"')).expanduser()


def folder_of(path: str | Path) -> Path:
    """The folder with the job's results.json: the path itself, its results/ (a bundle folder), or a results.json's.

    Raises
    ------
    ResultsViewError
        When neither the folder nor its results/ holds a results.json.
    """
    folder = _clean_path(path)
    if folder.is_file() and folder.name == 'results.json':
        folder = folder.parent
    for candidate in (folder / 'results', folder):
        if (candidate / 'results.json').is_file():
            return candidate
    raise ResultsViewError(f'No Palace results (results.json) in {folder} or its results folder.')


def _groups(folder: Path) -> dict[tuple[int, int], str]:
    """(dim, tag) -> mesh group name, from mesh_tags.json."""
    try:
        tags = json.loads((folder / 'mesh_tags.json').read_text())
    except (OSError, ValueError):
        return {}
    return {(int(entry[1]), int(entry[0])): name for name, entry in tags.items()}


def summary(path: str | Path) -> dict:
    """The job's answer and what else its folder holds.

    Returns
    -------
    dict
        ``{dir, kind, name, results, solver, mesh, fields, mesh_kind, touchstone}``. ``kind`` is the
        problem the user chose (the manifest's 'electrostatic'), not the answer's own name for it ('maxwell').
    """
    folder = folder_of(path)
    results = json.loads((folder / 'results.json').read_text())
    try:
        manifest = json.loads((folder / 'manifest.json').read_text())
    except (OSError, ValueError):
        manifest = {}
    mesh_file = folder / 'view' / 'mesh.npz'
    fields_file = folder / 'view' / pf.FIELDS_NAME
    return {'dir': str(folder), 'kind': manifest.get('kind') or results.get('kind'), 'name': manifest.get('name'),
            'results': results, 'solver': manifest.get('solver'), 'mesh': mesh_file.is_file(),
            'fields': fields_file.is_file(), 'mesh_kind': mesh_kind(folder, results, manifest),
            'touchstone': results.get('touchstone')}


def mesh_kind(folder: Path, results: dict, manifest: dict) -> str:
    """Which mesh view/mesh.npz is. ``runner.views`` exports mesh.msh as it is at the end of the job.

    Returns
    -------
    str
        'input-refined' when Palace's own AMR (Model.Refinement) refined the mesh in memory without saving it,
        so mesh.msh is still the job's input mesh. 'solved' when there was
        no refinement and the input mesh is the one solved on.
    """
    solver = manifest.get('solver') or {}
    try:
        model = json.loads((folder / 'palace.json').read_text()).get('Model') or {}
        amr = int((model.get('Refinement') or {}).get('MaxIts') or 0) > 0
    except (OSError, ValueError, TypeError, AttributeError):
        # A download without palace.json: the settings decide.
        amr = int(solver.get('amr_iterations') or 0) > 0
    return 'input-refined' if amr else 'solved'


def mesh(path: str | Path) -> view.MeshData:
    """The job's final mesh as Mesh page viewer data.

    Raises
    ------
    ResultsViewError
        When the job brought back no view/mesh.npz.
    """
    folder = folder_of(path)
    mesh_file = folder / 'view' / 'mesh.npz'
    if not mesh_file.is_file():
        raise ResultsViewError('This job brought back no mesh view (view/mesh.npz) - run it again with this version.')
    return view.load(mesh_file)


def _section_payload(triangles, lines, values) -> dict:
    """The shared part of a section answer: base64 triangles, outlines and values, and the triangle count."""
    return {'triangles': view.b64(triangles, np.float32), 'lines': view.b64(lines, np.float32),
            'values': view.b64(values, np.float32), 'cells': int(len(triangles) // _FLOATS_PER_TRIANGLE)}


def _cut_per_element(xyz: np.ndarray, tets: np.ndarray, axis_index: int, pos: float, per_element: np.ndarray):
    """Cut each element on its own, so its corners carry its constant value."""
    points = xyz[tets].reshape(-1, 3)
    own_tets = np.arange(len(points)).reshape(-1, 4)
    return view._cut(points, own_tets, axis_index, float(pos), np.repeat(per_element, 4).astype(np.float64))


class FieldData:
    """A loaded view/fields.npz with the mesh group names of its attributes.

    Parameters
    ----------
    path : Path
        The fields file.
    groups : dict
        (dim, tag) -> mesh group name.
    """

    def __init__(self, path: Path, groups: dict[tuple[int, int], str]):
        with np.load(path) as data:
            self.arrays = {key: data[key] for key in data.files}
        self.meta = json.loads(str(self.arrays.pop('meta')))
        self.groups = groups
        self.vol_xyz = self.arrays.get('vol_xyz')
        self.vol_tets = self.arrays.get('vol_tets')
        self.bnd_tris = self.arrays.get('bnd_tris')
        self.bnd_attr = self.arrays.get('bnd_attr')

    def name(self, dim: int, attr: int) -> str:
        """The mesh group of an attribute. One the mesh does not have is a face Palace added between two materials."""
        return self.groups.get((dim, int(attr)), f'material interface {int(attr)} (Palace)')

    def _ranges(self) -> dict:
        """Quantity -> [min, max] over every cycle, the volume and the boundary, plus the indicator's range."""
        ranges = {}
        for where, prefix in (('volume', 'vol'), ('boundary', 'bnd')):
            for quantity in self.meta[where]:
                for cycle in range(len(self.meta['cycles'])):
                    values = self.arrays.get(f'{prefix}_{quantity}_{cycle}')
                    if values is not None and len(values):
                        low, high = ranges.get(quantity, [float('inf'), float('-inf')])
                        ranges[quantity] = [min(low, float(values.min())), max(high, float(values.max()))]
        if 'vol_indicator' in self.arrays:
            indicator = self.arrays['vol_indicator']
            ranges['indicator'] = [float(indicator.min()), float(indicator.max())]
        return ranges

    def info(self) -> dict:
        """The meta plus the quantity labels, boundary groups (with face counts), volume groups, bounds and ranges."""
        ranges = self._ranges()
        boundary = []
        if self.bnd_attr is not None:
            for attribute, n_faces in zip(*np.unique(self.bnd_attr, return_counts=True)):
                boundary.append({'name': self.name(2, attribute), 'attribute': int(attribute), 'faces': int(n_faces)})
        low, high = self.vol_xyz.min(axis=0), self.vol_xyz.max(axis=0)
        quantities = set(self.meta['volume']) | set(self.meta['boundary'])
        volume_groups = [{'name': self.name(3, attribute), 'attribute': int(attribute)}
                         for attribute in np.unique(self.arrays['vol_attr'])]
        return {**self.meta, 'labels': {quantity: pf.LABEL.get(quantity, quantity) for quantity in quantities},
                'boundary_groups': boundary, 'bounds': [low.tolist(), high.tolist()], 'ranges': ranges,
                'volume_groups': volume_groups}

    def _values(self, where: str, quantity: str, cycle: int) -> np.ndarray:
        """The per-vertex values of a quantity and cycle on 'vol' or 'bnd'."""
        key = f'{where}_{quantity}_{int(cycle)}'
        if key not in self.arrays:
            raise ResultsViewError(f'No {quantity} for cycle {cycle} ({where}).')
        return self.arrays[key]

    def surface(self, cycle: int, quantity: str, names: list[str]) -> dict:
        """The boundary groups ``names``, each with its positions, triangle corners and the value at each position.

        Raises
        ------
        ResultsViewError
            When Palace wrote no boundary fields, or none of this quantity and cycle.
        """
        if self.bnd_tris is None:
            raise ResultsViewError('Palace wrote no boundary fields for this job.')
        values = self._values('bnd', quantity, cycle)
        xyz = self.arrays['bnd_xyz']
        groups = {}
        for attribute in np.unique(self.bnd_attr):
            name = self.name(2, attribute)
            if name not in names:
                continue
            triangles = self.bnd_tris[self.bnd_attr == attribute]
            used, local = np.unique(triangles, return_inverse=True)
            groups[name] = {'positions': view.b64(xyz[used], np.float32),
                            'indices': view.b64(local.reshape(-1), np.uint32),
                            'values': view.b64(values[used], np.float32), 'faces': int(len(triangles))}
        return {'cycle': int(cycle), 'quantity': quantity, 'groups': groups}

    def section(self, cycle: int, quantity: str, axis: str, pos: float) -> dict:
        """The volumes cut by the plane ``axis = pos``: triangles, outlines and the value at each triangle corner.

        The quantity 'indicator' is Palace's error indicator, constant on each element.

        Raises
        ------
        view.MeshViewError
            When ``axis`` is not x, y or z (a bad request, not a missing result).
        ResultsViewError
            When the quantity is missing.
        """
        if axis not in view.AXES:
            raise view.MeshViewError(f'axis is x, y or z, not {axis!r}')
        axis_index = view.AXES[axis]
        if quantity == 'indicator':
            indicator = self.arrays.get('vol_indicator')
            if indicator is None:
                raise ResultsViewError('Palace wrote no error indicator for this job.')
            triangles, lines, values = _cut_per_element(self.vol_xyz, self.vol_tets, axis_index, pos, indicator)
        else:
            triangles, lines, values = view._cut(self.vol_xyz, self.vol_tets, axis_index, float(pos),
                                                 self._values('vol', quantity, cycle).astype(np.float64))
        return {'axis': axis, 'pos': float(pos), **_section_payload(triangles, lines, values)}


def field_data(path: str | Path) -> FieldData:
    """The job's saved fields, cached per file version.

    Raises
    ------
    ResultsViewError
        When the job brought back no view/fields.npz.
    """
    folder = folder_of(path)
    fields_file = folder / 'view' / pf.FIELDS_NAME
    if not fields_file.is_file():
        raise ResultsViewError('This job brought back no fields (view/fields.npz): save a mode or a frequency '
                               '(Save fields on the Palace tab) and run it again.')
    return _cache.get((str(fields_file), fields_file.stat().st_mtime), lambda: FieldData(fields_file, _groups(folder)))
