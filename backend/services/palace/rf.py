"""Driven and eigenmode Palace runs.

The file is shipped in the bundle as qudes_palace_rf.py, and runner.py calls ``run()``. It is pure Python with no
imports from the webapp, like config.py and runner.py, because it runs on the cluster.

1. The outer wall of the mesh (every '<volume>___None' group) is split by the box face it lies on into 'wall_xmin' to
   'wall_zmax', so each face can be PEC, PMC or absorbing. This works on the mesh file's text (ASCII MSH 2.2).
2. palace.json is written (``config.driven`` or ``config.eigenmode``): every conductor PEC, the ports and junctions as
   LumpedPort or WavePort entries.
3. Palace runs, then results.json is written.

   driven
       The S-matrix of the ports (port-S.csv: magnitude in dB and phase in degrees, for every excitation). When the
       settings ask for it, also a Touchstone file <name>.s<N>p in RI format with each port's own reference impedance.
   eigenmode
       Each mode's frequency and Q (eig.csv) and each junction's energy participation (port-EPR.csv). When the
       settings ask for it, also the first-order energy-participation Hamiltonian, with the anharmonicities and
       cross-Kerr shifts (Minev et al., npj Quantum Inf. 7, 131 (2021))::

           E_J = (hbar/2e)^2 / Lj,   phi_mj^2 = p_mj h f_m / (2 E_J),
           alpha_m = -sum_j E_J phi_mj^4 / 2,   chi_mn = -sum_j E_J phi_mj^2 phi_nj^2
"""
from __future__ import annotations

import csv
import json
import math
import re
from pathlib import Path

try:
    from . import config
except ImportError:  # run as a script next to qudes_palace_config.py
    import qudes_palace_config as config

ELEMENT_DIM = {15: 0, 1: 1, 8: 1, 2: 2, 3: 2, 9: 2, 4: 3, 11: 3}  # MSH 2.2 element type -> dimension
H = 6.62607015e-34
HBAR = H / (2 * math.pi)
E = 1.602176634e-19

FACE_TOLERANCE = 1e-6  # a node is on a box face within this fraction of the box's largest extent
DEFAULT_PORT_OHM = 50.0  # Touchstone reference impedance of a port that states none
TOUCHSTONE_VALUES_PER_LINE = 8  # four complex values per line, for more than two ports

_S_COLUMN = re.compile(r'(\|S\[(\d+)\]\[(\d+)\]\|\s*\(dB\)|arg\(S\[(\d+)\]\[(\d+)\]\))')
_EPR_COLUMN = re.compile(r'p\[(\d+)\]')


class RFError(RuntimeError):
    """The mesh or Palace's output does not allow a driven or eigenmode result."""


def log(msg: str) -> None:
    """Print a line of the job's log."""
    print(f'[qudes-palace] {msg}', flush=True)


# ------------------------------------------------------------------ the mesh's outer wall, by face

def _msh_sections(lines: list[str]) -> tuple[int, int, int, dict]:
    """Where $PhysicalNames, $Nodes and $Elements start in an ASCII MSH 2.2 file, and its {(dim, tag): name}."""
    names_at, nodes_at, elements_at = lines.index('$PhysicalNames'), lines.index('$Nodes'), lines.index('$Elements')
    names = {}
    for row in lines[names_at + 2:names_at + 2 + int(lines[names_at + 1])]:
        dim, tag, name = row.split(maxsplit=2)
        names[(int(dim), int(tag))] = name.strip('"')
    return names_at, nodes_at, elements_at, names


def drop_interface_copies(mesh_path: Path) -> int:
    """Drop the interface copy of every face that is in two groups, rewriting mesh.msh.

    A face in two groups (a metal sheet or a port on the substrate / vacuum interface) stops Palace ("a non-periodic
    face cannot have multiple boundary elements"). The copy in the interface between two volumes ('<a>___<b>', not
    the outer wall '<a>___None') is dropped.

    Returns
    -------
    int
        How many triangles were dropped.
    """
    lines = Path(mesh_path).read_text().splitlines()
    if '$PhysicalNames' not in lines:  # no named groups: nothing can be in two of them
        return 0
    _, _, elements_at, names = _msh_sections(lines)
    volumes = {name for (dim, _), name in names.items() if dim == 3}

    def between_volumes(tag: int) -> bool:
        parts = names.get((2, tag), '').split('___')
        return len(parts) == 2 and parts[0] in volumes and parts[1] in volumes

    def face(fields):
        """The element's node set (its node list starts after the tags)."""
        return frozenset(fields[3 + int(fields[2]):])

    n_elements = int(lines[elements_at + 1])
    elements = [row.split() for row in lines[elements_at + 2:elements_at + 2 + n_elements]]
    is_surface = [ELEMENT_DIM.get(int(fields[1])) == 2 and int(fields[2]) > 0 for fields in elements]
    owned = {face(fields) for fields, surface in zip(elements, is_surface)
             if surface and not between_volumes(int(fields[3]))}
    kept = [fields for fields, surface in zip(elements, is_surface)
            if not (surface and between_volumes(int(fields[3])) and face(fields) in owned)]
    if len(kept) == n_elements:
        return 0
    rows = [' '.join([str(number + 1), *fields[1:]]) for number, fields in enumerate(kept)]
    text = lines[:elements_at + 1] + [str(len(rows))] + rows + lines[elements_at + 2 + n_elements:]
    Path(mesh_path).write_text('\n'.join(text) + '\n')
    return n_elements - len(kept)


def _face_of(points: list[tuple], low: list[float], high: list[float], tolerance: float):
    """The box side all ``points`` lie on, in ``config.SIDES`` order (xmin, xmax, ymin, ...), or None."""
    for index, side in enumerate(config.SIDES):
        axis = index // 2
        bound = low if index % 2 == 0 else high
        if all(abs(point[axis] - bound[axis]) <= tolerance for point in points):
            return side
    return None


def split_walls(mesh_path: Path, groups: dict) -> dict:
    """Move every triangle of the outer-wall groups (``'*___None'``) into a group per box face 'wall_<side>'.

    The box is the mesh's own extent. The interface copies of faces that are in two groups are dropped first. The
    mesh file is rewritten.

    Parameters
    ----------
    mesh_path : Path
        The ASCII MSH 2.2 mesh.
    groups : dict
        The mesh tags (group name to [tag, dim, ...]).

    Returns
    -------
    dict
        ``groups`` with the '___None' entries replaced by the wall_* ones.

    Raises
    ------
    RFError
        When the mesh has no outer wall group, or a wall triangle lies on no box face.
    """
    drop_interface_copies(mesh_path)
    lines = Path(mesh_path).read_text().splitlines()
    names_at, nodes_at, elements_at, names = _msh_sections(lines)
    walls = {tag for (dim, tag), name in names.items() if dim == 2 and name.endswith('___None')}
    if not walls:
        done = {name: [tag, 2] for (dim, tag), name in names.items() if dim == 2 and name.startswith('wall_')}
        if done:  # split already: the same mesh solved again
            return {**{key: value for key, value in groups.items() if not key.endswith('___None')}, **done}
        raise RFError('the mesh has no outer wall group (*___None)')
    xyz = {}
    for row in lines[nodes_at + 2:nodes_at + 2 + int(lines[nodes_at + 1])]:
        number, x, y, z = row.split()[:4]
        xyz[int(number)] = (float(x), float(y), float(z))
    low = [min(point[axis] for point in xyz.values()) for axis in range(3)]
    high = [max(point[axis] for point in xyz.values()) for axis in range(3)]
    tolerance = FACE_TOLERANCE * max(h - l for l, h in zip(low, high))
    top_tag = max([tag for (dim, tag) in names if dim == 2] + [0])
    side_tag = {side: top_tag + 1 + index for index, side in enumerate(config.SIDES)}
    used: set[str] = set()
    n_elements = int(lines[elements_at + 1])
    element_rows = []
    for fields in (row.split() for row in lines[elements_at + 2:elements_at + 2 + n_elements]):
        if ELEMENT_DIM.get(int(fields[1])) == 2 and int(fields[2]) > 0 and int(fields[3]) in walls:
            points = [xyz[int(node)] for node in fields[3 + int(fields[2]):]]
            side = _face_of(points, low, high, tolerance)
            if side is None:
                raise RFError('a triangle of the outer wall is on no face of the box')
            fields[3] = str(side_tag[side])
            used.add(side)
        element_rows.append(' '.join(fields))
    n_names = int(lines[names_at + 1])
    kept_names = [row for row in lines[names_at + 2:names_at + 2 + n_names]
                  if not (int(row.split()[0]) == 2 and int(row.split()[1]) in walls)]
    kept_names += [f'2 {side_tag[side]} "wall_{side}"' for side in config.SIDES if side in used]
    element_rows = [' '.join([str(number + 1), *row.split()[1:]]) for number, row in enumerate(element_rows)]
    text = (lines[:names_at + 1] + [str(len(kept_names))] + kept_names
            + lines[names_at + 2 + n_names:elements_at + 1] + [str(len(element_rows))] + element_rows
            + lines[elements_at + 2 + n_elements:])
    Path(mesh_path).write_text('\n'.join(text) + '\n')
    split = {key: value for key, value in groups.items() if not key.endswith('___None')}
    split.update({f'wall_{side}': [side_tag[side], 2] for side in config.SIDES if side in used})
    return split


def _names_of(group: str) -> set[str]:
    """The group names a mesh group is made of: 'conductor_ground@refine_band_1_0___vacuum' gives
    {'conductor_ground', 'vacuum'}."""
    return {part.split('@')[0] for part in group.split('___')}


def tag_maps(groups: dict) -> tuple[dict, list[int], dict]:
    """The volume tags, the conductor surface tags (all PEC) and the wall tags by side of a mesh after split_walls.

    Raises
    ------
    RFError
        When the substrate or vacuum volume is missing.
    """
    volumes = {name: int(entry[0]) for name, entry in groups.items() if int(entry[1]) == 3}
    for name in ('substrate', 'vacuum'):
        if name not in volumes:
            raise RFError(f'the mesh has no 3D group {name!r}: {sorted(groups)}')
    conductors = [int(entry[0]) for name, entry in groups.items()
                  if int(entry[1]) == 2 and any(part.startswith('conductor_') for part in _names_of(name))]
    walls = {name[len('wall_'):]: [int(entry[0])] for name, entry in groups.items() if name.startswith('wall_')}
    return volumes, conductors, walls


# ------------------------------------------------------------------ results

def read_csv(path: Path) -> tuple[list[str], list[list[float]]]:
    """A Palace CSV file as its header and its rows of floats.

    Raises
    ------
    RFError
        When the file is empty.
    """
    with open(path, newline='') as fh:
        rows = [[cell.strip() for cell in row] for row in csv.reader(fh, skipinitialspace=True) if row]
    if not rows:
        raise RFError(f'{path.name} is empty')
    return rows[0], [[float(v) for v in row] for row in rows[1:]]


def s_matrix(path: Path, n: int) -> dict:
    """The S-matrix of ports 1 to n from port-S.csv.

    Parameters
    ----------
    path : Path
        port-S.csv, with ``|S[i][j]|`` (dB) and arg(S[i][j]) (degrees) columns.
    n : int
        The number of ports.

    Returns
    -------
    dict
        ``{'freq_ghz': [...], 's_re': [f][i][j], 's_im': [f][i][j]}``. An entry Palace did not write, for a port
        that was not excited, stays NaN.
    """
    head, rows = read_csv(path)
    freq = [row[0] for row in rows]
    s_re = [[[math.nan] * n for _ in range(n)] for _ in rows]
    s_im = [[[math.nan] * n for _ in range(n)] for _ in rows]
    magnitude_column = {}
    for column, name in enumerate(head):
        match = _S_COLUMN.match(name)
        if not match:
            continue
        if match.group(2):
            magnitude_column[(int(match.group(2)), int(match.group(3)))] = column
            continue
        a, b = int(match.group(4)), int(match.group(5))
        if (a, b) in magnitude_column and a <= n and b <= n:
            for k, row in enumerate(rows):
                amplitude = 10 ** (row[magnitude_column[(a, b)]] / 20)
                phase = math.radians(row[column])
                s_re[k][a - 1][b - 1], s_im[k][a - 1][b - 1] = amplitude * math.cos(phase), amplitude * math.sin(phase)
    return {'freq_ghz': freq, 's_re': s_re, 's_im': s_im}


def touchstone(path: Path, s: dict, z0: list[float], name: str) -> None:
    """Write a Touchstone file of the S-matrix, with frequencies in GHz and real and imaginary parts.

    The file is version 1 when every port has the same reference impedance, else version 2 with its [Reference] line.
    A NaN entry is written as 0.
    """
    n = len(z0)
    lines = [f'! {name}: Palace driven solve (QuDeS)']
    version_2 = len(set(z0)) > 1
    if version_2:
        lines += ['[Version] 2.0', f'# GHz S RI R {z0[0]:g}', f'[Number of Ports] {n}',
                  *(['[Two-Port Data Order] 21_12'] if n == 2 else []), f'[Number of Frequencies] {len(s["freq_ghz"])}', '[Reference] ' + ' '.join(f'{z:g}' for z in z0),
                  '[Network Data]']
    else:
        lines.append(f'# GHz S RI R {z0[0]:g}')
    # A 2-port is written S11 S21 S12 S22 (column order); otherwise row by row.
    if n == 2:
        order = [(0, 0), (1, 0), (0, 1), (1, 1)]
    else:
        order = [(a, b) for a in range(n) for b in range(n)]
    for k, freq in enumerate(s['freq_ghz']):
        values = []
        for a, b in order:
            x, y = s['s_re'][k][a][b], s['s_im'][k][a][b]
            values += [0.0 if math.isnan(x) else x, 0.0 if math.isnan(y) else y]
        # One or two ports fit one line. More put each matrix row on its own lines, four complex values a line.
        if n <= 2:
            chunks = [values]
        else:
            chunks = [values[row * 2 * n:(row + 1) * 2 * n][start:start + TOUCHSTONE_VALUES_PER_LINE]
                      for row in range(n) for start in range(0, 2 * n, TOUCHSTONE_VALUES_PER_LINE)]
        for index, chunk in enumerate(chunks):
            lead = f'{freq:.9g}' if index == 0 else ' '
            lines.append(lead + ' ' + ' '.join(f'{v:.10g}' for v in chunk))
    if version_2:
        lines.append('[End]')
    Path(path).write_text('\n'.join(lines) + '\n')


def eigen(post: Path) -> list[dict]:
    """The modes of eig.csv: ``[{'index', 'f_ghz', 'f_im_ghz', 'q'}]``, None for a column Palace did not write."""
    head, rows = read_csv(post / 'eig.csv')
    column_of = {name: k for k, name in enumerate(head)}

    def pick(row, needle):
        column = next((k for name, k in column_of.items() if needle in name), None)
        return None if column is None else row[column]

    return [{'index': int(row[0]), 'f_ghz': pick(row, 'Re{f}'), 'f_im_ghz': pick(row, 'Im{f}'), 'q': pick(row, 'Q')}
            for row in rows]


def participation(post: Path, junction_index: dict[int, str], n_modes: int) -> dict[str, list[float]]:
    """The junctions' energy participations from port-EPR.csv: ``{junction name: [p of mode 1, 2, ...]}``.

    Empty when Palace wrote no port-EPR.csv.
    """
    path = post / 'port-EPR.csv'
    if not path.is_file():
        return {}
    head, rows = read_csv(path)
    participations: dict[str, list[float]] = {}
    for column, name in enumerate(head):
        match = _EPR_COLUMN.match(name)
        if match and int(match.group(1)) in junction_index:
            participations[junction_index[int(match.group(1))]] = [row[column] for row in rows][:n_modes]
    return participations


def epr_hamiltonian(modes: list[dict], epr: dict[str, list[float]], lj: dict[str, float]) -> dict:
    """First-order energy-participation quantization.

    Parameters
    ----------
    modes : list of dict
        The modes, with ``f_ghz``.
    epr : dict
        Junction name to its participation in each mode.
    lj : dict
        Junction name to its inductance in H.

    Returns
    -------
    dict
        ``{'anharmonicity_mhz': [per mode], 'chi_mhz': [[cross-Kerr]], 'ej_ghz': {junction: E_J / h}}``.
    """
    n = len(modes)
    ej = {j: (HBAR / (2 * E)) ** 2 / lj[j] / H for j in epr}  # Hz
    # Palace's p carries the sign of the junction's current against its direction; first order needs only |p|.
    phi2 = {j: [abs(epr[j][m]) * modes[m]['f_ghz'] * 1e9 / (2 * ej[j]) for m in range(n)] for j in epr}
    chi = [[-sum(ej[j] * phi2[j][a] * phi2[j][b] for j in epr) / 1e6 for b in range(n)] for a in range(n)]
    return {'anharmonicity_mhz': [chi[m][m] / 2 for m in range(n)], 'chi_mhz': chi,
            'ej_ghz': {j: v / 1e9 for j, v in ej.items()}}


# ------------------------------------------------------------------ the run

def run(here: Path, manifest: dict, groups: dict, run_palace, mesh_only: bool = False, device: str = 'CPU') -> int:
    """Split the walls, write mesh_tags.json and palace.json, run Palace and write results.json.

    Parameters
    ----------
    here : Path
        The job folder, with mesh.msh.
    manifest : dict
        A driven or eigenmode manifest.
    groups : dict
        The mesh tags.
    run_palace : callable
        Runs Palace in a folder.
    mesh_only : bool
        Stop after writing palace.json.
    device : str
        Palace's ``Solver.Device``.

    Returns
    -------
    int
        0.

    Raises
    ------
    RFError
        When the mesh or the config is not valid, or Palace's output is missing.
    """
    groups = split_walls(here / 'mesh.msh', groups)
    (here / 'mesh_tags.json').write_text(json.dumps(groups, indent=1))
    volumes, conductors, walls = tag_maps(groups)
    try:
        palace_config = config.build(manifest, mesh_file='mesh.msh', volume_tags=volumes, conductor_tags=conductors,
                                     wall_tags=walls, tags=groups, device=device)
    except ValueError as exc:
        raise RFError(str(exc)) from exc
    (here / 'palace.json').write_text(json.dumps(palace_config, indent=1))
    log('wrote mesh.msh, mesh_tags.json, palace.json')
    if mesh_only:
        return 0
    run_palace(here)
    post = here / 'postpro'
    ports = config.rf_ports(groups)
    results = results_of(manifest, ports, post)
    (here / 'results.json').write_text(json.dumps(results, indent=1))
    log('wrote results.json' + (f" and {results['touchstone']}" if results.get('touchstone') else ''))
    return 0


def _driven_port(port: dict) -> dict:
    """A port of a driven result; a junction port has the junction port impedance and its Lj and Cj."""
    is_junction = port['kind'] == 'junction'
    entry = {'index': port['index'], 'name': port['name'], 'kind': port['kind'],
             'impedance_ohm': port.get('impedance_ohm') or (config.JUNCTION_PORT_OHM if is_junction else None)}
    if is_junction:
        entry.update({'lj': port.get('lj'), 'cj': port.get('cj')})
    return entry


def _driven_results(manifest: dict, ports: list[dict], post: Path) -> dict:
    """The S-matrix result of a driven run, with a Touchstone file when the settings ask for it."""
    solver = manifest['solver']
    # Junctions count too when they are ports of their own (solver 'junction_ports'). They come after the others, as
    # Palace numbers them.
    excited = [port for port in ports if port['kind'] in ('lumped', 'wave')
               or (port['kind'] == 'junction' and solver.get('junction_ports'))]
    if not (post / 'port-S.csv').is_file():
        raise RFError('Palace finished but wrote no postpro/port-S.csv')
    matrix = s_matrix(post / 'port-S.csv', len(excited))
    results = {'kind': 'driven', 'ports': [_driven_port(port) for port in excited], **matrix}
    if solver.get('touchstone', True):
        title = manifest.get('name') or 'palace'
        name = f"{title}.s{len(excited)}p"
        impedances = [float(port.get('impedance_ohm') or DEFAULT_PORT_OHM) for port in excited]
        touchstone(post.parent / name, matrix, impedances, title)
        results['touchstone'] = name
    return results


def results_of(manifest: dict, ports: list[dict], post: Path) -> dict:
    """The results.json content of a driven or eigenmode run from Palace's postpro folder.

    Returns
    -------
    dict
        For a driven run, ``{'kind', 'ports', 'freq_ghz', 's_re', 's_im'}`` and maybe ``'touchstone'``. For an
        eigenmode run, ``{'kind', 'modes', 'junctions'}`` and, when Palace wrote participations, ``'participation'``
        and maybe ``'epr'``.

    Raises
    ------
    RFError
        When a driven run left no port-S.csv, or a CSV file is empty.
    """
    if manifest['kind'] == 'driven':
        return _driven_results(manifest, ports, post)
    solver = manifest['solver']
    modes = eigen(post)
    junctions = [port for port in ports if port['kind'] == 'junction']
    junction_names = {port['index']: port['name'] for port in junctions}
    junction_entries = [{'name': port['name'], 'key': port.get('key'), 'lj': port.get('lj')} for port in junctions]
    results = {'kind': 'eigenmode', 'modes': modes, 'junctions': junction_entries}
    epr = participation(post, junction_names, len(modes))
    if epr:
        results['participation'] = epr
        if solver.get('epr', True):
            lj = {port['name']: config.quantity(port.get('lj'), 'H') for port in junctions}
            results['epr'] = epr_hamiltonian(modes, epr, lj)
    return results
