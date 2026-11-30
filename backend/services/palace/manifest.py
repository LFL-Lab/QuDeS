"""Design and settings to the Palace manifest (a JSON-able dict).

The manifest is the mesh spec (``services/mesh/spec.py``: the layer stack, the substrate and vacuum box, the conductor
bodies, the Mesh page's mesh settings) plus what Palace needs to solve: the problem type, its solver settings and the
junctions. Palace takes a mesh file as its input. The bundle carries the mesh made on the Mesh page while it still
matches the spec. Otherwise the job meshes on the cluster with the same mesher (``mesh/mesher.py``) from the same spec.

Nets come from the GDS export summary (``gds_export.build_library``), where every connected metal body is a net.
Bodies that hold ground-plane metal are Palace ``Ground``, together with the outer vacuum wall. Every other body is a
signal net, a Palace ``Terminal``, named after the components whose metal forms it, as the Q3D build does. So the
electrostatic result is the Maxwell capacitance matrix of the signal nets with ground excluded, which is what the LOM
page takes.

The Palace problem types are the tabs of the Simulate page. Electrostatic, eigenmode, driven and mode analysis are
implemented. The others raise ``PalaceError`` until their settings exist. Eigenmode and driven take the mesh's ports
and junctions (config.py, rf.py) and the boundary kind of each face of the box ('boundaries': PEC, PMC or absorbing).

Mode analysis (BoundaryMode) is 2D. It solves the guided modes of the cross-section along the line drawn in the viewer
(``cross_section.py``), so its manifest carries that cross-section and meshes it with its own element sizes (Palace >
Mode analysis). The GDS is still written next to it as the record of the geometry.
"""
from __future__ import annotations

from backend.services import sim_thickness, stack_sim
from backend.services.mesh import spec as mesh_spec
from backend.services.mesh.spec import (  # noqa: F401 - the geometry helpers live with the mesh spec
    GDS_NAME, MeshSpecError, _num, layer_stack, mesh_rules, nets_from_bodies, safe_name, substrate,
)

MANIFEST_VERSION = 2
SIM_TYPES = ('electrostatic', 'magnetostatic', 'eigenmode', 'driven', 'transient', 'mode')
IMPLEMENTED = ('electrostatic', 'eigenmode', 'driven', 'mode')

# Palace > Electrostatic settings on the Simulate page, with their defaults. The mesh is the Mesh page's.
ELECTROSTATIC_DEFAULTS = {
    'use_local_mesh': True,     # the Mesh page's mesh goes up with the bundle while it matches the design
    'order': 2,                 # finite-element order
    'amr_iterations': 3,        # adaptive mesh refinement passes (0 = none)
    'amr_tolerance': 1e-3,
    'linear_tolerance': 1e-10,
}


# Palace > Mode analysis settings: the guided modes of the cross-section at one frequency.
MODE_DEFAULTS = {
    'freq_ghz': 5.0,            # operating frequency
    'n_modes': 1,               # modes to compute
    'target_index': None,       # effective index the search is centered on; None lets Palace choose from the materials
    'tolerance': 1e-6,          # eigensolver tolerance
    'save_modes': 0,            # field files written for this many modes (ParaView)
    'impedance': True,          # characteristic impedance of each signal conductor against its neighboring ground
    'side_margin_um': 0.0,      # extra substrate and vacuum beyond the two ends of the cut line
    # Element sizes in um of the 2D cross-section mesh. None derives them from its smallest feature.
    'mesh_min_um': None,        # next to the metal
    'mesh_max_um': None,        # far from it
    'order': 2,                 # finite-element order
}
MODE_SOLVER_KEYS = ('freq_ghz', 'n_modes', 'target_index', 'tolerance', 'save_modes', 'impedance', 'order')

FEM_KEYS = ('order', 'amr_iterations', 'amr_tolerance', 'linear_tolerance')
SIDES = ('xmin', 'xmax', 'ymin', 'ymax', 'zmin', 'zmax')
BOUNDARY_KINDS = ('pec', 'pmc', 'absorbing')

# Palace > Driven settings: S-parameters of the lumped and wave ports over a sweep.
DRIVEN_DEFAULTS = {
    'use_local_mesh': True, 'order': 2, 'amr_iterations': 0, 'amr_tolerance': 1e-3, 'linear_tolerance': 1e-8,
    'min_ghz': 4.0, 'max_ghz': 8.0, 'step_ghz': 0.01,
    'save_step': 0,                 # fields written every n-th frequency (0: none)
    'adaptive_tolerance': 1e-3,     # Palace's adaptive sweep solves only the frequencies it needs (0: every one)
    'touchstone': True,             # also write the S-matrix as a Touchstone file <name>.s<N>p
    'junction_ports': False,        # each junction a 50 ohm port in the S-matrix (no Lj), for black-box quantization
    **{f'boundary_{s}': 'absorbing' for s in SIDES},
}
# Palace > Eigenmode settings: modes, Q, and the junctions' energy participation.
EIGENMODE_DEFAULTS = {
    'use_local_mesh': True, 'order': 2, 'amr_iterations': 0, 'amr_tolerance': 1e-3, 'linear_tolerance': 1e-8,
    'target_ghz': 5.0, 'n_modes': 4, 'eigen_tolerance': 1e-6, 'eigen_solver': 'Default', 'save_modes': 0,
    'epr': True,                    # anharmonicities and cross-Kerr from the junctions' participation (first order)
    **{f'boundary_{s}': 'pec' for s in SIDES},
}
RF_SOLVER_KEYS = {
    'driven': FEM_KEYS + ('min_ghz', 'max_ghz', 'step_ghz', 'save_step', 'adaptive_tolerance', 'touchstone',
               'junction_ports'),
    'eigenmode': FEM_KEYS + ('target_ghz', 'n_modes', 'eigen_tolerance', 'eigen_solver', 'save_modes', 'epr'),
}
DEFAULTS = {'electrostatic': ELECTROSTATIC_DEFAULTS, 'mode': MODE_DEFAULTS, 'driven': DRIVEN_DEFAULTS,
            'eigenmode': EIGENMODE_DEFAULTS}

JUNCTION_KEYS = ('key', 'center_um', 'layer', 'bodies')  # what the manifest keeps of each junction of the summary


class PalaceError(ValueError):
    """The design or settings cannot make a Palace job."""


def sim_type(settings: dict) -> str:
    """The Palace problem type of the settings, from ``model.palace_sim`` (default 'palace_eigenmode').

    Raises
    ------
    PalaceError
        When the type is unknown or not implemented.
    """
    key = str((settings.get('model') or {}).get('palace_sim') or 'palace_eigenmode')
    kind = key.removeprefix('palace_')
    if kind not in SIM_TYPES:
        raise PalaceError(f'Unknown Palace simulation {key!r}.')
    if kind not in IMPLEMENTED:
        raise PalaceError(f'Palace {kind} is not available yet (implemented: {", ".join(IMPLEMENTED)}).')
    return kind


def boundaries(tab: dict) -> dict[str, str]:
    """The box's six faces from the tab's ``boundary_<side>`` fields: ``{side: 'pec' | 'pmc' | 'absorbing'}``.

    Raises
    ------
    PalaceError
        When a face has an unknown kind.
    """
    kinds = {}
    for side in SIDES:
        kind = str(tab.get(f'boundary_{side}') or 'pec').lower()
        if kind not in BOUNDARY_KINDS:
            raise PalaceError(f'The {side} face of the box is PEC, PMC or absorbing, not {kind!r}.')
        kinds[side] = kind
    return kinds


def mesh_signature(manifest: dict) -> str:
    """The signature of the mesh this manifest needs (mesh/spec.py): a mesh made on the Mesh page for the same spec."""
    return mesh_spec.signature(manifest)


def _solver_keys(kind: str) -> tuple:
    """The tab fields that go into the manifest's solver section."""
    if kind == 'mode':
        return MODE_SOLVER_KEYS
    return RF_SOLVER_KEYS.get(kind, FEM_KEYS)


def _check_rf(kind: str, tab: dict, spec: dict, summary: dict) -> None:
    """Check that a driven problem has a port and a valid sweep, and an eigenmode problem a target frequency."""
    ports = [port for port in spec.get('ports') or [] if port['kind'] in ('lumped', 'wave')]
    if kind == 'driven':
        if not ports and not (tab.get('junction_ports') and summary['junctions']):
            raise PalaceError('A driven simulation needs at least one lumped or wave port: add one in the Ports panel.')
        start_ghz, stop_ghz, step_ghz = (_num(tab[key], 0.0) for key in ('min_ghz', 'max_ghz', 'step_ghz'))
        if not (0 < start_ghz < stop_ghz and step_ghz > 0):
            raise PalaceError('The sweep needs 0 < start < stop and a step above 0 GHz.')
    elif not _num(tab['target_ghz'], 0.0) > 0:
        raise PalaceError('Eigenmode needs a target frequency above 0 GHz.')


def _cut_model(design: dict, model: dict) -> dict:
    """The model a mode analysis cuts, with the bottom chip's substrate thickness when a stack hides the model's.

    In a stack every chip has its own substrate thickness, and the bottom chip's is the one the cut uses.
    """
    if stack_sim.is_stack(design) and sim_thickness.substrate_um(model) is None:
        bottom = min(stack_sim.info_of(design)['chips'], key=lambda chip: float(chip['z_bottom']))
        thickness_mm = float(bottom['z_top']) - float(bottom['z_bottom'])
        return {**model, 'substrate_thickness': thickness_mm * stack_sim.MM_TO_UM}
    return model


def _add_mode_analysis(manifest: dict, design: dict, model: dict, tab: dict) -> None:
    """Add the cross-section, its 2D mesh sizes and the side margin of a mode analysis to the manifest."""
    from backend.services import cross_section

    try:
        # Palace's mode analysis has one substrate: the chip Simulate has, cut on its own. A Q2D build cuts a stack.
        manifest['cross_section'] = cross_section.build({**design, 'stack': None}, _cut_model(design, model))
    except cross_section.CrossSectionError as exc:
        raise PalaceError(str(exc)) from exc
    if not _num(tab['freq_ghz'], 0.0) > 0:
        raise PalaceError('Mode analysis needs a frequency above 0 GHz.')
    manifest['mesh'] = {'min_um': tab['mesh_min_um'], 'max_um': tab['mesh_max_um'], 'rules': []}
    manifest['domain']['side_margin_um'] = _num(tab['side_margin_um'], 0.0)


def build(design: dict, settings: dict, gds_path: str) -> dict:
    """Write the GDS to ``gds_path`` (what the bundle uploads) and return the manifest.

    Parameters
    ----------
    design : dict
        The design document.
    settings : dict
        The simulation settings: ``model`` and the ``palace_<kind>`` tab. Blank (null) tab fields keep their default.
    gds_path : str
        Where the GDS is written.

    Returns
    -------
    dict
        The mesh spec without its version, plus ``version``, ``kind``, ``junctions`` and ``solver``. RF problems add
        ``solver.boundaries``, and mode analysis adds ``cross_section`` and its own ``mesh``.

    Raises
    ------
    PalaceError
        When the problem type, the mesh spec, the nets or the solver settings do not make a valid job.
    """
    kind = sim_type(settings)
    model = settings.get('model') or {}
    given = {key: value for key, value in (settings.get(f'palace_{kind}') or {}).items() if value is not None}
    tab = {**DEFAULTS[kind], **given}
    try:
        spec, summary = mesh_spec.build(design, settings, gds_path)
    except MeshSpecError as exc:
        raise PalaceError(str(exc)) from exc
    if not spec['nets']['signals']:
        raise PalaceError('No signal conductor found: every metal body is ground. Palace needs at least one '
                          'conductor besides the ground plane.')
    manifest = {key: value for key, value in spec.items() if key != 'version'}
    manifest.update(version=MANIFEST_VERSION, kind=kind,
                    junctions=[{key: junction[key] for key in JUNCTION_KEYS} for junction in summary['junctions']],
                    solver={key: tab[key] for key in _solver_keys(kind)})
    if kind in RF_SOLVER_KEYS:
        manifest['solver']['boundaries'] = boundaries(tab)
        _check_rf(kind, tab, spec, summary)
    if kind == 'mode':
        _add_mode_analysis(manifest, design, model, tab)
    return manifest
