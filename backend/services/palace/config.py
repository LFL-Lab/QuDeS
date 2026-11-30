"""Manifest and mesh attribute tags to a Palace configuration (a dict, written as JSON).

Pure Python with no imports from the webapp. The file is copied into the bundle and runs on the cluster (runner.py),
and the tests import it here.

Electrostatic problem. Every signal net is a numbered ``Terminal``. Palace solves a unit voltage on each in turn and
assembles the Maxwell capacitance matrix, written to ``terminal-C.csv``. The ground-plane bodies and the outer vacuum
wall are ``Ground``. The terminal order is the order of ``manifest['nets']['signals']``, so row i of the matrix is
signal net i.

Driven and eigenmode problems. Every conductor is PEC (superconducting metal). The design's lumped ports are
``LumpedPort`` entries with their impedance. In a driven problem each is its own excitation, so one run gives the whole
S-matrix. In an eigenmode problem a port is a load, and its share of each mode's loss is reported. Wave ports are
``WavePort`` entries on the box's side faces (driven only). Junctions are ``LumpedPort`` entries that are never
excited, with the Model & GDS tab's Lj, Cj and Rj. In an eigenmode problem the inductive energy in each junction is
Palace's energy-participation ratio (``port-EPR.csv``). Each of the six faces of the box is PEC, PMC or absorbing
(manifest solver ``boundaries``). The runner splits the mesh's outer wall into ``wall_<side>`` groups for that.

Mesh units are um (``L0`` = 1e-6), because the mesh is built from the GDS as it is.

Mesh refinement is Palace's own AMR (``Model.Refinement``, which bisects the elements it marks and never moves a node).
"""
from __future__ import annotations

from typing import Any

L0_M = 1e-6  # the mesh coordinates are in um

VERBOSITY = 2  # Palace's Problem.Verbose level for every problem the app writes
AMR_UPDATE_FRACTION = 0.7  # Palace's Refinement.UpdateFraction (Doerfler marking fraction)
ELECTROSTATIC_MAX_ITS = 400  # CG iterations for the electrostatic solve
RF_MAX_ITS = 1000  # GMRES iterations for a frequency-domain solve


def terminal_order(manifest: dict) -> list[str]:
    """The signal net names in terminal order: terminal i is ``manifest['nets']['signals'][i - 1]``."""
    return [net['name'] for net in manifest['nets']['signals']]


def materials(manifest: dict, volume_tags: dict[str, int]) -> list[dict]:
    """Palace's Materials for the mesh's volume groups.

    Parameters
    ----------
    manifest : dict
        The job manifest.
    volume_tags : dict of str to int
        Volume group name to its 3D attribute.

    Returns
    -------
    list of dict
        One ``{'Attributes', 'Permittivity'}`` entry per group, in attribute order.

    Raises
    ------
    ValueError
        When a volume group has no material.

    Notes
    -----
    The groups are 'substrate' (the spec's substrate), 'vacuum', and in a chip stack each block of
    ``manifest['stack']['blocks']`` (each chip's substrate, a gap fill) with its own permittivity.
    """
    permittivity = {'substrate': manifest['substrate']['permittivity'], 'vacuum': 1.0}
    for block in (manifest.get('stack') or {}).get('blocks') or []:
        permittivity[block['name']] = block['permittivity']
    unknown = sorted(set(volume_tags) - set(permittivity))
    if unknown:
        raise ValueError(f'no material for the volume group(s) {", ".join(unknown)}')
    by_attribute = sorted(volume_tags.items(), key=lambda item: item[1])
    return [{'Attributes': [tag], 'Permittivity': permittivity[name]} for name, tag in by_attribute]


def refinement(solver: dict) -> dict[str, Any]:
    """Palace's AMR (``Model.Refinement``), empty when it is off."""
    if int(solver.get('amr_iterations') or 0) <= 0:
        return {}
    return {'Refinement': {'Tol': solver['amr_tolerance'], 'MaxIts': int(solver['amr_iterations']),
                           'UpdateFraction': AMR_UPDATE_FRACTION}}


def electrostatic(manifest: dict, mesh_file: str, volume_tags: dict[str, int], ground_tags: list[int],
                  terminal_tags: dict[str, list[int]], device: str = 'CPU') -> dict[str, Any]:
    """The Palace config of an electrostatic (capacitance matrix) problem.

    Parameters
    ----------
    manifest : dict
        The job manifest.
    mesh_file : str
        The mesh path as Palace should read it.
    volume_tags : dict of str to int
        The 3D attributes of 'substrate', 'vacuum' and a stack's other blocks.
    ground_tags : list of int
        The 2D attributes held at 0 V: the outer wall and the ground bodies.
    terminal_tags : dict of str to list of int
        Net name to its 2D attributes.
    device : str
        Palace's ``Solver.Device`` ('CPU' or 'GPU').

    Returns
    -------
    dict
        The Palace configuration.

    Raises
    ------
    ValueError
        When a volume tag, a net's surface or the ground surface is missing.
    """
    for name in ('substrate', 'vacuum'):
        if name not in volume_tags:
            raise ValueError(f'missing volume tag {name!r}')
    order = terminal_order(manifest)
    missing = [net for net in order if not terminal_tags.get(net)]
    if missing:
        raise ValueError(f'no mesh surface for net(s): {", ".join(missing)}')
    if not ground_tags:
        raise ValueError('no ground surface in the mesh')
    solver = manifest['solver']
    return {
        'Problem': {'Type': 'Electrostatic', 'Verbose': VERBOSITY, 'Output': 'postpro'},
        'Model': {'Mesh': mesh_file, 'L0': L0_M, **refinement(solver)},
        'Domains': {'Materials': materials(manifest, volume_tags)},
        'Boundaries': {
            'Ground': {'Attributes': sorted(set(ground_tags))},
            'Terminal': [{'Index': index, 'Attributes': sorted(set(terminal_tags[net]))}
                         for index, net in enumerate(order, start=1)],
        },
        'Solver': {
            'Device': device, 'Order': int(solver['order']),
            'Electrostatic': {'Save': 1},
            'Linear': {'Type': 'Default', 'KSPType': 'CG', 'Tol': solver['linear_tolerance'],
                       'MaxIts': ELECTROSTATIC_MAX_ITS},
        },
    }


def _nearest_ground_path(conductor_intervals: list, ground_intervals: list, z: float, eps_um: float):
    """The shortest straight path across a gap from a conductor edge to a ground edge, as ``(gap, path)`` or None.

    The path stops ``eps_um`` short of each metal edge, and gaps no wider than ``2 * eps_um`` are skipped.
    """
    best = None
    for left, right in conductor_intervals:
        for ground_left, ground_right in ground_intervals:
            if ground_left >= right:  # ground to the right: the conductor's right edge to the ground's left edge
                gap = ground_left - right
                path = [[right + eps_um, z], [ground_left - eps_um, z]]
            elif ground_right <= left:  # ground to the left
                gap = left - ground_right
                path = [[left - eps_um, z], [ground_right + eps_um, z]]
            else:
                continue
            if gap > 2 * eps_um and (best is None or gap < best[0]):
                best = (gap, path)
    return best


def voltage_paths(manifest: dict, eps_um: float = 1e-3) -> list[dict]:
    """The characteristic-impedance voltage path of each signal conductor of the cross-section.

    Parameters
    ----------
    manifest : dict
        A mode manifest with its ``cross_section``.
    eps_um : float
        How far the path stops short of each metal edge, in um.

    Returns
    -------
    list of dict
        ``[{'net', 'index', 'path': [[x, z], [x, z]]}]`` in um, indices 1, 2, ... in the order of the signal nets.

    Notes
    -----
    The path is a straight line across the gap from the conductor's edge to the nearest ground metal on its own layer,
    at the layer's mid-height. The first layer that has both the conductor and ground is used. A conductor with no
    ground on its layer has no path, because its impedance cannot be defined.
    """
    cross = manifest['cross_section']
    paths = []
    for net in cross['nets']['signals']:
        for row in cross['layers']:
            conductor_intervals = [interval for conductor in row['conductors'] if conductor['net'] == net
                                   for interval in conductor['intervals']]
            ground_intervals = [interval for conductor in row['conductors'] if conductor['ground']
                                for interval in conductor['intervals']]
            if not conductor_intervals or not ground_intervals:
                continue
            z_mid = row['z0_um'] + row['thickness_um'] / 2.0
            best = _nearest_ground_path(conductor_intervals, ground_intervals, z_mid, eps_um)
            if best:
                paths.append({'net': net, 'index': len(paths) + 1, 'path': best[1]})
                break
    return paths


def mode(manifest: dict, mesh_file: str, volume_tags: dict[str, int], pec_tags: list[int],
         device: str = 'CPU') -> dict[str, Any]:
    """The Palace config of a boundary mode analysis of the 2D cross-section mesh.

    Parameters
    ----------
    manifest : dict
        A mode manifest.
    mesh_file : str
        The mesh path as Palace should read it.
    volume_tags : dict of str to int
        The 2D domain attributes of 'substrate' and 'vacuum'.
    pec_tags : list of int
        The 1D boundary attributes of every conductor outline and the outer wall.
    device : str
        Palace's ``Solver.Device``.

    Returns
    -------
    dict
        The Palace configuration.

    Raises
    ------
    ValueError
        When a domain tag or every PEC edge is missing.

    Notes
    -----
    A mode problem has no terminals, so the signal and ground conductors are all perfect conductors.
    """
    for name in ('substrate', 'vacuum'):
        if name not in volume_tags:
            raise ValueError(f'missing domain tag {name!r}')
    if not pec_tags:
        raise ValueError('no conductor or wall edge in the mesh')
    solver = manifest['solver']
    substrate = manifest['substrate']
    boundary_mode: dict[str, Any] = {'Freq': float(solver['freq_ghz']), 'N': int(solver['n_modes']),
                                     'Tol': float(solver['tolerance']), 'Save': int(solver['save_modes'])}
    if solver.get('target_index'):
        boundary_mode['Target'] = float(solver['target_index'])
    boundaries: dict[str, Any] = {'PEC': {'Attributes': sorted(set(pec_tags))}}
    paths = voltage_paths(manifest) if solver.get('impedance') else []
    if paths:
        boundaries['Postprocessing'] = {
            'Impedance': [{'Index': path['index'], 'VoltagePath': path['path']} for path in paths]}
    substrate_material = {'Attributes': [volume_tags['substrate']], 'Permittivity': substrate['permittivity']}
    if substrate.get('loss_tangent'):
        substrate_material['LossTan'] = substrate['loss_tangent']
    vacuum_material = {'Attributes': [volume_tags['vacuum']], 'Permittivity': 1.0}
    return {
        'Problem': {'Type': 'BoundaryMode', 'Verbose': VERBOSITY, 'Output': 'postpro'},
        'Model': {'Mesh': mesh_file, 'L0': L0_M},
        'Domains': {'Materials': [substrate_material, vacuum_material]},
        'Boundaries': boundaries,
        'Solver': {'Device': device, 'Order': int(solver['order']), 'BoundaryMode': boundary_mode},
    }


# ------------------------------------------------------------------ driven and eigenmode

SIDES = ('xmin', 'xmax', 'ymin', 'ymax', 'zmin', 'zmax')
BOUNDARY_KINDS = ('pec', 'pmc', 'absorbing')
SI = {'f': 1e-15, 'p': 1e-12, 'n': 1e-9, 'u': 1e-6, 'µ': 1e-6, 'm': 1e-3, 'k': 1e3, 'M': 1e6, 'G': 1e9}


def quantity(text, unit: str) -> float | None:
    """Parse a value with an optional SI prefix and unit.

    Parameters
    ----------
    text : str or number or None
        For example '12nH', '2 fF' or '50'.
    unit : str
        The unit symbol, such as 'H', 'F' or 'Ohm'. A bare number is in this unit's SI base.

    Returns
    -------
    float or None
        The value in SI units, or None when ``text`` is blank.

    Raises
    ------
    ValueError
        When ``text`` is not a value in ``unit``.
    """
    stripped = str(text if text is not None else '').strip()
    if not stripped:
        return None
    if stripped.endswith(unit):
        stripped = stripped[: -len(unit)].strip()
    try:
        return float(stripped)
    except ValueError:
        pass
    if stripped and stripped[-1] in SI:
        try:
            return float(stripped[:-1]) * SI[stripped[-1]]
        except ValueError:
            pass
    raise ValueError(f'{text!r} is not a value in {unit}')


JUNCTION_PORT_OHM = 50.0  # a junction's port in a driven problem with junction_ports


def rf_ports(tags: dict[str, list]) -> list[dict]:
    """The ports and junctions of ``mesh_tags.json`` in Palace's order.

    Parameters
    ----------
    tags : dict of str to list
        Group name to ``[tag, dim, info]``. Only entries whose info is a dict are ports or junctions.

    Returns
    -------
    list of dict
        ``[{'index', 'group', 'tag', 'kind', 'name', ...}]``. The lumped and wave ports come first, sorted by name,
        which is the S-matrix's order. Then come the junctions, sorted by name. Indices run 1, 2, ...
    """
    found = [{'group': group, 'tag': int(entry[0]), **entry[2]} for group, entry in tags.items()
             if len(entry) > 2 and isinstance(entry[2], dict)]
    ports = sorted((port for port in found if port['kind'] in ('lumped', 'wave')), key=lambda port: port['name'])
    junctions = sorted((port for port in found if port['kind'] == 'junction'), key=lambda port: port['name'])
    return [{**port, 'index': index} for index, port in enumerate(ports + junctions, start=1)]


def _direction(p: dict) -> list[float]:
    """A port's integration line direction, required by Palace's LumpedPort."""
    direction = p.get('direction')
    if not direction:
        raise ValueError(f"{p['kind']} {p['name']} has no integration line (its direction)")
    return [float(component) for component in direction]


def _junction_entry(port: dict) -> dict:
    """The LumpedPort entry of a junction with its L and, when given, C and R."""
    values = {key: quantity(port.get(key), unit) for key, unit in (('lj', 'H'), ('cj', 'F'), ('rj', 'Ohm'))}
    if not values['lj']:
        raise ValueError(f"junction {port['key']} has no Lj (Model & GDS tab, junctions)")
    entry = {'Index': port['index'], 'Attributes': [port['tag']], 'Direction': _direction(port), 'L': values['lj']}
    if values['cj']:
        entry['C'] = values['cj']
    if values['rj']:
        entry['R'] = values['rj']
    return entry


def lumped_ports(ports: list[dict], driven: bool, junction_ports: bool = False) -> list[dict]:
    """Palace's LumpedPort entries.

    Parameters
    ----------
    ports : list of dict
        From ``rf_ports``.
    driven : bool
        A driven problem: every port is its own excitation.
    junction_ports : bool
        In a driven problem, make each junction a 50 ohm port of its own.

    Returns
    -------
    list of dict
        The entries, in the order of ``ports``. Wave ports are left out.

    Notes
    -----
    A lumped port gets its impedance. A junction gets its L, C and R, or with ``junction_ports`` in a driven problem a
    50 ohm port with no L, C or R, because black-box quantization puts them back.
    """
    entries = []
    for port in ports:
        if port['kind'] == 'junction' and driven and junction_ports:
            entries.append({'Index': port['index'], 'Attributes': [port['tag']], 'Direction': _direction(port),
                            'R': JUNCTION_PORT_OHM, 'Excitation': port['index']})
        elif port['kind'] == 'lumped':
            entry = {'Index': port['index'], 'Attributes': [port['tag']], 'Direction': _direction(port),
                     'R': float(port['impedance_ohm'])}
            if driven:
                entry['Excitation'] = port['index']
            entries.append(entry)
        elif port['kind'] == 'junction':
            entries.append(_junction_entry(port))
    return entries


def wave_ports(ports: list[dict]) -> list[dict]:
    """Palace's WavePort entries, each its own excitation and offset by its de-embedding length (um)."""
    return [{'Index': port['index'], 'Attributes': [port['tag']], 'Mode': 1,
             'Offset': float(port.get('deembed_um') or 0.0), 'Excitation': port['index']}
            for port in ports if port['kind'] == 'wave']


def outer_boundaries(boundaries: dict, wall_tags: dict[str, list[int]], driven: bool) -> dict[str, Any]:
    """The box's faces grouped by boundary kind.

    Parameters
    ----------
    boundaries : dict
        Side to 'pec', 'pmc' or 'absorbing'. A side not given is PEC.
    wall_tags : dict of str to list of int
        Side to its face attributes.
    driven : bool
        A driven problem. Absorbing faces are second order there and first order in an eigenmode problem.

    Returns
    -------
    dict
        ``{'pec_walls': [tags]}`` plus ``'PMC'`` and ``'Absorbing'`` entries when any face has that kind.

    Raises
    ------
    ValueError
        When a side has an unknown kind.
    """
    by_kind: dict[str, list[int]] = {}
    for side in SIDES:
        kind = (boundaries or {}).get(side) or 'pec'
        if kind not in BOUNDARY_KINDS:
            raise ValueError(f'the {side} face is one of {", ".join(BOUNDARY_KINDS)}, not {kind!r}')
        by_kind.setdefault(kind, []).extend(wall_tags.get(side) or [])
    grouped: dict[str, Any] = {'pec_walls': sorted(set(by_kind.get('pec', [])))}
    if by_kind.get('pmc'):
        grouped['PMC'] = {'Attributes': sorted(set(by_kind['pmc']))}
    if by_kind.get('absorbing'):
        grouped['Absorbing'] = {'Attributes': sorted(set(by_kind['absorbing'])), 'Order': 2 if driven else 1}
    return grouped


def lossy_materials(manifest: dict, volume_tags: dict[str, int]) -> list[dict]:
    """``materials()`` with each dielectric's loss tangent (the substrate's, a stack block's), for a frequency-domain
    problem's loss."""
    loss_tangent = {'substrate': manifest['substrate'].get('loss_tangent') or 0.0}
    for block in (manifest.get('stack') or {}).get('blocks') or []:
        loss_tangent[block['name']] = block.get('loss_tangent') or 0.0
    name_of_tag = {tag: name for name, tag in volume_tags.items()}
    entries = materials(manifest, volume_tags)
    for entry in entries:
        tangent = loss_tangent.get(name_of_tag[entry['Attributes'][0]])
        if tangent:
            entry['LossTan'] = float(tangent)
    return entries


def _rf(manifest: dict, mesh_file: str, volume_tags: dict[str, int], conductor_tags: list[int],
        wall_tags: dict[str, list[int]], tags: dict[str, list], driven: bool, device: str) -> tuple[dict, list[dict]]:
    """The config shared by driven and eigenmode problems, and the ports from ``rf_ports``."""
    solver = manifest['solver']
    ports = rf_ports(tags)
    walls = outer_boundaries(solver.get('boundaries') or {}, wall_tags, driven)
    pec_tags = sorted(set(conductor_tags) | set(walls.pop('pec_walls')))
    boundaries: dict[str, Any] = {'PEC': {'Attributes': pec_tags}, **walls}
    lumped = lumped_ports(ports, driven, bool(solver.get('junction_ports')))
    if lumped:
        boundaries['LumpedPort'] = lumped
    waves = wave_ports(ports)
    if waves:
        if not driven:
            waves = [{key: value for key, value in wave.items() if key != 'Excitation'} for wave in waves]
        boundaries['WavePort'] = waves
    config = {
        'Problem': {'Type': 'Driven' if driven else 'Eigenmode', 'Verbose': VERBOSITY, 'Output': 'postpro'},
        'Model': {'Mesh': mesh_file, 'L0': L0_M, **refinement(solver)},
        'Domains': {'Materials': lossy_materials(manifest, volume_tags)},
        'Boundaries': boundaries,
        # A complex coarse solve can be faster for a frequency-domain problem (see the Palace documentation).
        'Solver': {'Device': device, 'Order': int(solver['order']),
                   'Linear': {'Type': 'Default', 'KSPType': 'GMRES', 'Tol': solver['linear_tolerance'],
                              'MaxIts': RF_MAX_ITS, 'ComplexCoarseSolve': True}},
    }
    return config, ports


def _is_excited(port: dict, solver: dict) -> bool:
    """Whether a port is an excitation of a driven problem."""
    if port['kind'] in ('lumped', 'wave'):
        return True
    return bool(port['kind'] == 'junction' and solver.get('junction_ports'))


def driven(manifest: dict, mesh_file: str, volume_tags: dict[str, int], conductor_tags: list[int],
           wall_tags: dict[str, list[int]], tags: dict[str, list], device: str = 'CPU') -> dict[str, Any]:
    """The Palace config of a driven problem: S-parameters over the sweep.

    Every lumped and wave port is excited in turn, so one run gives the whole S-matrix. With an adaptive tolerance
    Palace solves only the frequencies it needs and interpolates the rest (its PROM).

    Parameters
    ----------
    manifest : dict
        A driven manifest.
    mesh_file : str
        The mesh path as Palace should read it.
    volume_tags : dict of str to int
        Volume group name to its 3D attribute.
    conductor_tags : list of int
        The conductor surfaces, all PEC.
    wall_tags : dict of str to list of int
        Side of the box to its face attributes.
    tags : dict of str to list
        The mesh tags, for the ports and junctions.
    device : str
        Palace's ``Solver.Device``.

    Returns
    -------
    dict
        The Palace configuration.

    Raises
    ------
    ValueError
        When there is no port to excite or the sweep is not valid.
    """
    config, ports = _rf(manifest, mesh_file, volume_tags, conductor_tags, wall_tags, tags, True, device)
    solver = manifest['solver']
    if not any(_is_excited(port, solver) for port in ports):
        raise ValueError('a driven problem needs at least one lumped or wave port (Ports panel on the Simulate page)')
    start_ghz, stop_ghz, step_ghz = float(solver['min_ghz']), float(solver['max_ghz']), float(solver['step_ghz'])
    if not (0 < start_ghz < stop_ghz) or not step_ghz > 0:
        raise ValueError('the sweep needs 0 < start < stop and a step above 0 (GHz)')
    sweep: dict[str, Any] = {'Samples': [{'Type': 'Linear', 'MinFreq': start_ghz, 'MaxFreq': stop_ghz,
                                          'FreqStep': step_ghz, 'SaveStep': int(solver.get('save_step') or 0)}]}
    if solver.get('adaptive_tolerance'):
        sweep['AdaptiveTol'] = float(solver['adaptive_tolerance'])
    config['Solver']['Driven'] = sweep
    return config


def eigenmode(manifest: dict, mesh_file: str, volume_tags: dict[str, int], conductor_tags: list[int],
              wall_tags: dict[str, list[int]], tags: dict[str, list], device: str = 'CPU') -> dict[str, Any]:
    """The Palace config of an eigenmode problem.

    It finds the modes nearest the target frequency, their Q (from the lumped ports' loads, lossy dielectrics and an
    absorbing face) and each junction's energy participation. The parameters are those of ``driven``.

    Returns
    -------
    dict
        The Palace configuration.
    """
    config, _ = _rf(manifest, mesh_file, volume_tags, conductor_tags, wall_tags, tags, False, device)
    solver = manifest['solver']
    eigen: dict[str, Any] = {'Target': float(solver['target_ghz']), 'N': int(solver['n_modes']),
                             'Tol': float(solver['eigen_tolerance']), 'Save': int(solver.get('save_modes') or 0)}
    if solver.get('eigen_solver') and solver['eigen_solver'] != 'Default':
        eigen['Type'] = solver['eigen_solver']
    config['Solver']['Eigenmode'] = eigen
    return config


def build(manifest: dict, **kw) -> dict[str, Any]:
    """The Palace config of the manifest's kind ('electrostatic', 'driven', 'eigenmode' or 'mode').

    Raises
    ------
    ValueError
        For any other kind, or from the kind's builder.
    """
    if manifest['kind'] == 'electrostatic':
        return electrostatic(manifest, **kw)
    if manifest['kind'] == 'driven':
        return driven(manifest, **kw)
    if manifest['kind'] == 'eigenmode':
        return eigenmode(manifest, **kw)
    if manifest['kind'] == 'mode':
        return mode(manifest, **kw)
    raise ValueError(f"Palace {manifest['kind']} is not implemented")
