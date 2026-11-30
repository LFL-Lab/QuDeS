"""The Palace job's own script. It runs on the HPC inside the Slurm job, or on this computer for a local run.

It is shipped in the bundle as qudes_palace_run.py and imports nothing from the app; the modules it needs are shipped
next to it::

    python qudes_palace_run.py manifest.json [--mesh-only]

1. It takes the mesh. That is the one made on the Mesh page when it came along (manifest ``mesh.prebuilt``, with
   mesh.msh and mesh_tags.json next to the manifest). Otherwise it meshes the manifest's spec itself with the same
   mesher (qudes_mesh.py, ``services/mesh/mesher.py``: Meshwell, with conductors as zero-thickness surfaces
   conductor_<net> and conductor_ground).
2. It writes palace.json (config.py) from the mesh's physical-group tags. Nothing hard-codes a tag number.
3. It runs Palace (MPI) and turns its terminal-C.csv into results.json.

For driven and eigenmode problems, steps 2 and 3 are qudes_palace_rf.py's (rf.py): ports, junctions, the box's faces,
S-parameters and a Touchstone file, modes and energy participation.

The cluster needs ``palace`` on the PATH (override with ``$QUDES_PALACE_CMD``, for example
"apptainer exec palace.sif palace"). The Python that runs this needs gdstk, shapely, meshio, meshwell and gmsh only
when it meshes itself. Result parsing and the tag mapping are tested locally; Palace itself is not run by the local tests.

Mode analysis (manifest kind "mode", problem type BoundaryMode) is a different, smaller pipeline. The 2D cross-section
in the manifest is meshed directly with Gmsh (no GDS, no Meshwell: ``build_mode_mesh``) into a triangle mesh in the
plane of x along the cut line and z height. Palace solves the guided modes on it, and mode-kn.csv and mode-Z.csv
become results.json. The Gmsh meshing is tested locally.
"""
from __future__ import annotations

import csv
import json
import os
import re
import shlex
import subprocess
import sys
import threading
import time
from pathlib import Path

try:
    from . import config
except ImportError:  # run as a script next to qudes_palace_config.py
    import qudes_palace_config as config
try:
    from backend.services.mesh import mesher
except ImportError:  # run as a script next to qudes_mesh.py
    import qudes_mesh as mesher
try:
    from . import rf
except ImportError:  # run as a script next to qudes_palace_rf.py
    import qudes_palace_rf as rf
try:
    from . import fields
except ImportError:  # run as a script next to qudes_palace_fields.py
    import qudes_palace_fields as fields


class RunError(RuntimeError):
    """The job cannot go on: a missing group, a failed Palace run, missing output."""


def log(msg: str) -> None:
    """Print a line of the job's log."""
    print(f'[qudes-palace] {msg}', flush=True)


# ------------------------------------------------------------ results

def parse_terminal_c(path: Path, nets: list[str]) -> dict:
    """Palace's terminal-C.csv (Maxwell capacitance matrix, farads) as ``{'nets', 'matrix_F', 'unit', 'kind'}``.

    Raises
    ------
    RunError
        When the matrix is not n x n for the n nets.
    """
    with open(path, newline='') as fh:
        rows = [row for row in csv.reader(fh) if row]
    body = [[float(v) for v in row[1:]] for row in rows[1:]]
    if len(body) != len(nets) or any(len(row) != len(nets) for row in body):
        raise RunError(f'{path.name} is {len(body)}x{len(body[0]) if body else 0}, expected {len(nets)}x{len(nets)}')
    return {'nets': nets, 'matrix_F': body, 'unit': 'F', 'kind': 'maxwell'}


# ------------------------------------------------------------ mesh tags -> Palace

def tag_maps(manifest: dict, groups: dict[str, tuple[int, int]]) -> tuple[dict, list, dict]:
    """The volume tags, ground surface tags and terminal tags from Meshwell's physical groups.

    The ground is every conductor_ground surface plus the outer walls ('___None'). A stack's other blocks are volumes
    too.

    Raises
    ------
    RunError
        When the substrate or vacuum volume is missing.
    """
    groups = {name: (entry[0], entry[1]) for name, entry in groups.items()}  # a port's info is not needed here
    volumes = {name: tag for name, (tag, dim) in groups.items() if dim == 3}
    for name in ('substrate', 'vacuum'):
        if name not in volumes:
            raise RunError(f'the mesh has no 3D group {name!r}: {sorted(groups)}')

    def names_of(group: str) -> set[str]:
        """'conductor_ground@refine_band_1_0___vacuum' gives {'conductor_ground', 'vacuum'}."""
        return {part.split('@')[0] for part in group.split('___')}

    ground = [tag for name, (tag, dim) in groups.items()
              if dim == 2 and ('conductor_ground' in names_of(name) or name.endswith('___None'))]
    terminals = {}
    for net in config.terminal_order(manifest):
        token = f'conductor_{net}'
        terminals[net] = [tag for name, (tag, dim) in groups.items() if dim == 2 and token in names_of(name)]
    return volumes, ground, terminals


# ------------------------------------------------------------ mode analysis: 2D cross-section

MODE_TOL_UM = 1e-5
MIN_NEAR_UM = 0.1  # bounds on the derived element size next to the metal, in um
MAX_NEAR_UM = 2.0
DISTANCE_SAMPLING = 100  # Gmsh Distance field samples per curve


def mode_domain(manifest: dict) -> dict:
    """The 2D domain of a mode analysis, in um.

    x runs along the cut line, from 0 to its length plus the side margin on each end. z is the height above the
    substrate's top surface: vacuum above, the substrate, and vacuum below it.
    """
    cross, domain = manifest['cross_section'], manifest['domain']
    margin = domain.get('side_margin_um', 0.0)
    thickness = manifest['substrate']['thickness_um']
    return {'x0': -margin, 'x1': cross['length_um'] + margin, 'z_top': domain['vacuum_above_um'],
            'z_bottom': -thickness - domain['vacuum_below_um'], 'substrate_um': thickness}


def mode_shapes(manifest: dict) -> list[dict]:
    """Every conductor piece the cut line crosses: ``{'net', 'ground', 'layer', 'sheet', 'rect': [x0, z0, x1, z1]}``.

    A sheet is flat, so its z0 equals its z1.
    """
    shapes = []
    for row in manifest['cross_section']['layers']:
        sheet = bool(row['sheet']) or row['thickness_um'] <= 0
        for conductor in row['conductors']:
            for a, b in conductor['intervals']:
                shapes.append({'net': conductor['net'], 'ground': conductor['ground'], 'layer': row['layer'],
                               'sheet': sheet, 'rect': [a, row['z0_um'], b, row['z0_um'] if sheet else row['z1_um']]})
    return shapes


def mode_sizing(manifest: dict) -> dict:
    """Mesh element sizes of a mode analysis, in um.

    Next to the metal the size comes from the smallest feature: a conductor's width or thickness, or the gap between
    neighboring conductors of a layer. Far away it comes from the width of the cross-section. The Simulate page's
    values override both.

    Returns
    -------
    dict
        ``{'near_um', 'far_um', 'span_um', 'grow_um'}``. ``grow_um`` is the distance over which elements grow from the
        near size to the far one.
    """
    domain = mode_domain(manifest)
    features = []
    by_layer: dict[int, list] = {}
    for shape in mode_shapes(manifest):
        a, z0, b, z1 = shape['rect']
        features.append(b - a)
        if z1 > z0:
            features.append(z1 - z0)
        by_layer.setdefault(shape['layer'], []).append((a, b))
    for intervals in by_layer.values():
        intervals.sort()
        features += [after[0] - before[1] for before, after in zip(intervals, intervals[1:])
                     if after[0] - before[1] > MODE_TOL_UM]
    span = domain['x1'] - domain['x0']
    near = manifest['mesh'].get('min_um')
    if not near:
        if not features:
            raise RunError('the cut line crosses no conductor, so there is no feature to size the mesh by')
        near = min(max(min(features) / 3.0, MIN_NEAR_UM), MAX_NEAR_UM)
    far = manifest['mesh'].get('max_um') or max(span / 10.0, near * 4.0)
    # A short growth distance keeps the mesh small away from the metal.
    grow = manifest['mesh'].get('grow_um') or max(span / 3.0, near * 10)
    return {'near_um': float(near), 'far_um': float(far), 'span_um': span, 'grow_um': float(grow)}


def _on_edge(box, rect, tol=MODE_TOL_UM) -> bool:
    """Is the curve with bounding box `box` (x0, z0, x1, z1) a piece of the outline of `rect`?"""
    bx0, bz0, bx1, bz1 = box
    rx0, rz0, rx1, rz1 = rect
    if bx1 - bx0 <= tol:  # a vertical curve: on the left or right side, within the height
        return (abs(bx0 - rx0) <= tol or abs(bx0 - rx1) <= tol) and bz0 >= rz0 - tol and bz1 <= rz1 + tol
    if bz1 - bz0 <= tol:  # a horizontal curve: on the bottom or top, within the width
        return (abs(bz0 - rz0) <= tol or abs(bz0 - rz1) <= tol) and bx0 >= rx0 - tol and bx1 <= rx1 + tol
    return False


def build_mode_mesh(manifest: dict, mesh_path: Path, interfaces: bool = False) -> dict[str, tuple[int, int]]:
    """Mesh the cross-section with Gmsh into mesh.msh (version 2.2, first-order triangles).

    Parameters
    ----------
    manifest : dict
        A mode manifest.
    mesh_path : Path
        Where the mesh is written.
    interfaces : bool
        Split the outlines by what they face, for surface-loss postprocessing (thick metal only).
        'conductor_<net>_ms' is the bottom of metal standing on the substrate's top surface, 'conductor_<net>_ma' the
        rest of its outline (vacuum), and 'sa' the bare substrate top surface between the metal (an internal edge,
        not PEC).

    Returns
    -------
    dict
        ``{physical name: (tag, dim)}``. The surfaces are 'substrate' and 'vacuum'.
        The edges are 'conductor_<net>' for every conductor outline (a flat sheet is a line inside the domain) and
        'wall' for the rest of the outer boundary, all of them PEC for Palace.

    Raises
    ------
    RunError
        When a group comes out empty.
    """
    import gmsh

    dom, size, shapes = mode_domain(manifest), mode_sizing(manifest), mode_shapes(manifest)
    log(f"mesh sizes: near {size['near_um']:.3f} um, far {size['far_um']:.2f} um; {len(shapes)} conductor piece(s)")
    # Gmsh's Ctrl-C handler can only be installed from the main thread, and a background job (the
    # surface-loss cross-section, for one) meshes in a job thread.
    gmsh.initialize(interruptible=threading.current_thread() is threading.main_thread())
    try:
        gmsh.option.setNumber('General.Terminal', 0)
        gmsh.model.add('mode')
        occ = gmsh.model.occ
        x0, x1, zt, zb, t = dom['x0'], dom['x1'], dom['z_top'], dom['z_bottom'], dom['substrate_um']
        # The order matters below: the substrate first, then the vacuum, then the bottom of the domain.
        objects = [(2, occ.addRectangle(x0, -t, 0, x1 - x0, t)), (2, occ.addRectangle(x0, 0, 0, x1 - x0, zt)),
                   (2, occ.addRectangle(x0, zb, 0, x1 - x0, -t - zb))]
        tools = []
        for sh in shapes:
            a, z0, b, z1 = sh['rect']
            if sh['sheet']:
                tools.append((1, occ.addLine(occ.addPoint(a, z0, 0), occ.addPoint(b, z0, 0))))
            else:
                tools.append((2, occ.addRectangle(a, z0, 0, b - a, z1 - z0)))
        _, mapping = occ.fragment(objects, tools)
        occ.synchronize()

        def surfaces(i):
            return {tag for dim, tag in mapping[i] if dim == 2}

        n = len(objects)
        conductor_faces = set().union(*[surfaces(n + j) for j, (dim, _) in enumerate(tools) if dim == 2], set())
        substrate = surfaces(0) - conductor_faces
        vacuum = set().union(*(surfaces(i) for i in range(1, n)))
        vacuum = vacuum - conductor_faces - substrate

        pec: dict[str, list[int]] = {}
        wall: list[int] = []
        sa: list[int] = []
        domain_rect = [x0, zb, x1, zt]
        for dim, tag in gmsh.model.getEntities(1):
            box = gmsh.model.getBoundingBox(dim, tag)
            box = (box[0], box[1], box[3], box[4])
            owner = next((sh for sh in shapes if _on_edge(box, sh['rect'])), None)
            on_top = abs(box[1]) <= MODE_TOL_UM and abs(box[3]) <= MODE_TOL_UM  # flat, on the substrate's top surface
            if owner is not None:
                name = f"conductor_{owner['net']}"
                if interfaces:
                    name += '_ms' if on_top and abs(owner['rect'][1]) <= MODE_TOL_UM else '_ma'
                pec.setdefault(name, []).append(tag)
            elif _on_edge(box, domain_rect):
                wall.append(tag)
            elif interfaces and on_top:
                sa.append(tag)
        if wall:
            pec['wall'] = wall

        groups: dict[str, tuple[int, int]] = {}
        counter = 0
        for name, dim, tags in [('substrate', 2, sorted(substrate)), ('vacuum', 2, sorted(vacuum)),
                                *((k, 1, sorted(v)) for k, v in sorted(pec.items())),
                                *((('sa', 1, sorted(sa)),) if interfaces else ())]:
            if not tags:
                raise RunError(f'the cross-section mesh has no {name!r} (check the line and the layer stack)')
            counter += 1
            gmsh.model.addPhysicalGroup(dim, tags, counter, name)
            groups[name] = (counter, dim)

        edge_curves = sorted({c for v in pec.values() for c in v})
        field = gmsh.model.mesh.field
        dist = field.add('Distance')
        field.setNumbers(dist, 'CurvesList', edge_curves)
        field.setNumber(dist, 'Sampling', DISTANCE_SAMPLING)
        thr = field.add('Threshold')
        field.setNumber(thr, 'InField', dist)
        field.setNumber(thr, 'SizeMin', size['near_um'])
        field.setNumber(thr, 'SizeMax', size['far_um'])
        field.setNumber(thr, 'DistMin', size['near_um'])
        field.setNumber(thr, 'DistMax', size['grow_um'])
        background = thr
        corner = manifest['mesh'].get('corner_um')
        if corner and corner < size['near_um']:
            # Finer still at the metal's corners (the field's singular points), grading out to the near size.
            def at_corner(tag):
                x_point, z_point = gmsh.model.getValue(0, tag, [])[:2]
                return any(min(abs(x_point - x) for x in (sh['rect'][0], sh['rect'][2])) <= MODE_TOL_UM
                           and min(abs(z_point - z) for z in (sh['rect'][1], sh['rect'][3])) <= MODE_TOL_UM
                           for sh in shapes)

            pts = [tag for _, tag in gmsh.model.getEntities(0) if at_corner(tag)]
            cdist = field.add('Distance')
            field.setNumbers(cdist, 'PointsList', pts)
            cthr = field.add('Threshold')
            field.setNumber(cthr, 'InField', cdist)
            field.setNumber(cthr, 'SizeMin', corner)
            field.setNumber(cthr, 'SizeMax', size['near_um'])
            field.setNumber(cthr, 'DistMin', corner)
            # Grow by about 25 % per element: a geometric grading from the corner size to the near size.
            field.setNumber(cthr, 'DistMax', 4 * size['near_um'])
            field.setNumber(cthr, 'StopAtDistMax', 1)  # beyond it no limit: the edge field decides
            background = field.add('Min')
            field.setNumbers(background, 'FieldsList', [thr, cthr])
        field.setAsBackgroundMesh(background)
        gmsh.option.setNumber('Mesh.MeshSizeFromPoints', 0)
        gmsh.option.setNumber('Mesh.MeshSizeFromCurvature', 0)
        gmsh.option.setNumber('Mesh.MeshSizeExtendFromBoundary', 0)
        gmsh.option.setNumber('Mesh.MshFileVersion', 2.2)
        gmsh.option.setNumber('Mesh.SaveAll', 0)
        gmsh.model.mesh.generate(2)
        gmsh.write(str(mesh_path))
        log(f"mesh: {len(gmsh.model.mesh.getNodes()[0])} nodes")
        return groups
    finally:
        gmsh.finalize()


def parse_mode_csv(path: Path) -> dict:
    """One of Palace's ``mode-*.csv`` files as ``{'columns': [header, ...], 'rows': [[float, ...], ...]}``.

    Raises
    ------
    RunError
        When the file is empty.
    """
    with open(path, newline='') as fh:
        rows = [[cell.strip() for cell in row] for row in csv.reader(fh, skipinitialspace=True) if row]
    if not rows:
        raise RunError(f'{path.name} is empty')
    return {'columns': rows[0], 'rows': [[float(v) for v in row] for row in rows[1:]]}


def mode_results(manifest: dict, post: Path) -> dict:
    """The results.json content of a mode analysis.

    There is one entry per computed mode with its propagation constant, effective index and errors (mode-kn.csv).
    When impedance was asked for, each mode also has each signal conductor's Z, L and C per unit length (mode-Z.csv).
    These use the power-voltage definition, with the voltage along the path of ``config.voltage_paths``.
    """
    kn = parse_mode_csv(post / 'mode-kn.csv')
    col = {name: i for i, name in enumerate(kn['columns'])}

    def pick(row, *needles):
        for name, i in col.items():
            if all(n in name for n in needles):
                return row[i]
        return None

    z = parse_mode_csv(post / 'mode-Z.csv') if (post / 'mode-Z.csv').is_file() else None
    nets = {p['index']: p['net'] for p in config.voltage_paths(manifest)} if manifest['solver'].get('impedance') else {}
    modes = []
    for r, row in enumerate(kn['rows']):
        mode = {'index': int(row[0]), 'kn_re_per_m': pick(row, 'Re{kn}'), 'kn_im_per_m': pick(row, 'Im{kn}'),
                'n_eff_re': pick(row, 'Re{n_eff}'), 'n_eff_im': pick(row, 'Im{n_eff}'),
                'error_backward': pick(row, 'Bkwd'), 'error_absolute': pick(row, 'Abs')}
        if z and r < len(z['rows']):
            per_net: dict[str, dict] = {}
            for i, name in enumerate(z['columns']):
                match = re.match(r'(Z_PV|L_PV|C_PV)\[(\d+)\]', name)
                if match and int(match.group(2)) in nets:
                    per_net.setdefault(nets[int(match.group(2))], {})[match.group(1)] = z['rows'][r][i]
            if per_net:
                mode['impedance'] = per_net
        modes.append(mode)
    return {'kind': 'mode', 'freq_ghz': manifest['solver']['freq_ghz'], 'modes': modes,
            'units': {'kn': '1/m', 'Z_PV': 'Ohm', 'L_PV': 'H/m', 'C_PV': 'F/m'}}


def _run_palace(here: Path) -> None:
    """Run Palace on palace.json in ``here``: ``$QUDES_PALACE_CMD`` (default ``palace``), MPI over
    ``$SLURM_NTASKS`` processes."""
    ranks = os.environ.get('SLURM_NTASKS') or '1'
    cmd = shlex.split(os.environ.get('QUDES_PALACE_CMD') or 'palace') + ['-np', ranks, 'palace.json']
    log('running: ' + ' '.join(cmd))
    try:
        rc = subprocess.run(cmd, cwd=here).returncode
    except FileNotFoundError as exc:  # wsl.exe on a Windows without WSL, or no `palace` on the PATH
        raise RunError(f'could not start Palace ({cmd[0]} not found; set $QUDES_PALACE_CMD or install it): {exc}') from exc
    if rc:
        raise RunError(f'Palace exited with code {rc}')


def run_mode(manifest_path: Path, manifest: dict, mesh_only: bool = False) -> int:
    """Mesh the cross-section, write palace.json, run Palace's mode analysis and write results.json. Returns 0."""
    here = manifest_path.parent
    groups = build_mode_mesh(manifest, here / 'mesh.msh')
    (here / 'mesh_tags.json').write_text(json.dumps(groups, indent=1))
    volumes = {name: groups[name][0] for name in ('substrate', 'vacuum')}
    pec = [tag for name, (tag, dim) in groups.items() if dim == 1]
    cfg = config.build(manifest, mesh_file='mesh.msh', volume_tags=volumes, pec_tags=pec,
                       device=os.environ.get('QUDES_PALACE_DEVICE', 'CPU'))
    (here / 'palace.json').write_text(json.dumps(cfg, indent=1))
    log('wrote mesh.msh, mesh_tags.json, palace.json')
    if mesh_only:
        return 0
    _run_palace(here)
    if not (here / 'postpro' / 'mode-kn.csv').is_file():
        raise RunError('Palace finished but wrote no postpro/mode-kn.csv')
    (here / 'results.json').write_text(json.dumps(mode_results(manifest, here / 'postpro'), indent=1))
    log('wrote results.json')
    return 0


# ------------------------------------------------------------------ main

def run(manifest_path: Path, mesh_only: bool = False) -> int:
    """Run the job of a manifest: take or make the mesh, solve, write the views.

    Returns
    -------
    int
        The exit code, 0 on success.
    """
    manifest = json.loads(manifest_path.read_text())
    if manifest['kind'] == 'mode':
        return run_mode(manifest_path, manifest, mesh_only)
    here = manifest_path.parent
    threads = int(os.environ.get('SLURM_CPUS_PER_TASK') or 1)
    prebuilt = ((here / 'mesh.msh').is_file() and (here / 'mesh_tags.json').is_file()
                and (manifest.get('mesh') or {}).get('prebuilt'))
    if prebuilt:
        log('using the mesh made on the Mesh page (mesh.msh)')
        # Each entry is [tag, dim] or [tag, dim, info].
        groups = {name: tuple(entry) for name, entry in json.loads((here / 'mesh_tags.json').read_text()).items()}
    else:
        bodies = mesher.read_bodies(manifest, here / manifest['gds'])
        log(f"{len(bodies)} conductor group(s) read from the GDS")
        groups = mesher.build_mesh(manifest, bodies, here / 'mesh.msh', threads)
        (here / 'mesh_tags.json').write_text(json.dumps(groups, indent=1))
    returncode = solve(here, manifest, groups, mesh_only)
    if not mesh_only and returncode == 0:
        views(here, manifest)
    return returncode


def mesh_exporter():
    """mesh/export.py (qudes_mesh_export.py in a bundle): the mesh viewer's arrays of mesh.msh - needs meshio."""
    try:
        from backend.services.mesh import export
    except ImportError:
        import qudes_mesh_export as export
    return export


def _saved_frequencies(manifest: dict) -> list[float] | None:
    """The frequencies a driven run saved fields at (GHz), for the field labels; None for other runs."""
    solver = manifest['solver']
    if manifest['kind'] != 'driven' or int(solver.get('save_step') or 0) <= 0:
        return None
    start, stop, step = float(solver['min_ghz']), float(solver['max_ghz']), float(solver['step_ghz'])
    n_points = int(round((stop - start) / step)) + 1
    return [round(start + i * step, 9) for i in range(0, n_points, int(solver['save_step']))]


def views(here: Path, manifest: dict) -> None:
    """Write view/, what the Results page shows: the final mesh (mesh.npz) and the saved fields (fields.npz).

    Both are small enough to come back with the results. This is best effort, because a job without them still has
    its answer.
    """
    out = here / 'view'
    saved = _saved_frequencies(manifest)
    try:
        meta = fields.export(here / 'postpro', out, saved)
        log(f"field view: {len(meta['cycles'])} saved field(s) in view/{fields.FIELDS_NAME}")
    except fields.FieldsError as exc:
        log(f'no field view: {exc}')
    except Exception as exc:  # noqa: BLE001 - the answer is written already
        log(f'no field view ({type(exc).__name__}: {exc})')
    try:
        out.mkdir(parents=True, exist_ok=True)  # a run without saved fields has made no view/ yet
        mesh_exporter().export(here, out / 'mesh.npz')
        log('mesh view: view/mesh.npz')
    except ImportError as exc:
        log(f'no mesh view: the Python running the job has no meshio ({exc})')
    except Exception as exc:  # noqa: BLE001
        log(f'no mesh view ({type(exc).__name__}: {exc})')


def solve(here: Path, manifest: dict, groups: dict, mesh_only: bool = False) -> int:
    """Write palace.json for the mesh in ``here``, run Palace and write results.json. Returns 0.

    Driven and eigenmode problems go to rf.py (ports, junctions, the box's faces, S-parameters or modes).
    """
    if manifest['kind'] in ('driven', 'eigenmode'):
        return rf.run(here, manifest, groups, _run_palace, mesh_only, os.environ.get('QUDES_PALACE_DEVICE', 'CPU'))
    # A sheet on the substrate is in two groups, which stops Palace.
    dropped = rf.drop_interface_copies(here / 'mesh.msh')
    if dropped:
        log(f'dropped {dropped} interface copies of metal / port triangles')
    volumes, ground, terminals = tag_maps(manifest, groups)
    cfg = config.build(manifest, mesh_file='mesh.msh', volume_tags=volumes, ground_tags=ground,
                       terminal_tags=terminals, device=os.environ.get('QUDES_PALACE_DEVICE', 'CPU'))
    (here / 'palace.json').write_text(json.dumps(cfg, indent=1))
    log('wrote mesh.msh, mesh_tags.json, palace.json')
    if mesh_only:
        return 0
    _run_palace(here)
    out = here / 'postpro' / 'terminal-C.csv'
    if not out.is_file():
        raise RunError(f'Palace finished but wrote no {out.relative_to(here)}')
    (here / 'results.json').write_text(json.dumps(parse_terminal_c(out, config.terminal_order(manifest)), indent=1))
    log('wrote results.json')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(run(Path(sys.argv[1]), mesh_only='--mesh-only' in sys.argv))
    except (RunError, rf.RFError, mesher.MeshRunError) as exc:
        log(f'ERROR: {exc}')
        sys.exit(2)
