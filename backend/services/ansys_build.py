"""Build an AEDT project from the simulation settings, and optionally solve it.

This runs inside the sim worker process (``sim_worker.py``), never in the web server, because pyaedt keeps a
process-global AEDT session and can block for minutes.

The pipeline follows the settings schema in ``frontend/src/sim/simSchema.js``:

1. Write the current, edited geometry to GDS (``gds_export.py``).
2. Start a fresh AEDT session and open or create the project. Designs this build owns (same names) are deleted and
   recreated; other designs are left alone.
3. For each enabled design (Maxwell 3D, Q3D, Q2D, HFSS eigenmode, HFSS driven modal or terminal), draw the substrate
   and vacuum box, import the GDS layer by layer, assign conductors, add junctions as lumped RLC or ports, add
   lumped and wave ports, the mesh, setups, sweeps, and excitations or nets.
4. Optionally analyze each design and collect the results: eigenmodes, EPR, the capacitance matrix and Touchstone
   files.

AEDT model units are millimeters. Internally this module works in micrometers, like the GDS and the settings.
``_mm()`` converts coordinates on the way into AEDT and ``_bbox_um()`` converts bounding boxes on the way back.
"""
from __future__ import annotations

import math
import re
import time
from pathlib import Path

from shapely.geometry import Point

from backend.services import mesh_rules, sim_thickness, stack_sim
from backend.services.junction_impedance import impedance_text, inductance_h, junction_impedance
from backend.services.layout.stack import BUMP_VERTICES
from backend.services.gds_export import UNIT_TO_UM, write_band_gds, write_gds

DESIGN_KEYS = ('maxwell', 'q3d', 'q2d', 'eigenmode', 'drivenmodal', 'driventerminal')

# Metal presets -> AEDT library material (created if missing), conductivity S/m.
METAL_MATERIALS = {
    'pec': ('pec', None),
    'aluminum': ('aluminum', 3.8e7),
    'copper': ('copper', 5.8e7),
    'tantalum': ('tantalum', 7.61e6),
    'niobium': ('niobium', 6.93e6),
}


MODEL_UNITS = 'mm'
# HFSS Driven Modal: the most frequency points across all sweeps of a setup together. Each point of an N-port sweep
# stores N^2 complex S-parameters in the results and the Touchstone export, so the cap keeps those files to a size a
# download and the Results page can handle (about 100 MB for 10 ports).
MAX_SWEEP_POINTS = 25000
# Interpolating sweep tolerance (%) and maximum solutions when the setup names none. These are HFSS's own defaults.
INTERP_TOL_PERCENT = 0.5
INTERP_MAX_SOLUTIONS = 250
# Q3D percent error (%) for the per-entry matrix convergence check when the setup names none. This is Q3D's own
# default convergence target.
Q3D_PERCENT_ERROR = 1.0


class BuildError(RuntimeError):
    """A build that cannot go on; the message tells the user what to fix."""


def _mm(values):
    """um -> AEDT model units (mm), for a number or a list of numbers."""
    if isinstance(values, (list, tuple)):
        return [v / 1000.0 for v in values]
    return values / 1000.0


def _bbox_um(obj) -> list[float]:
    """An AEDT object's bounding box (model units, mm) in um."""
    return [v * 1000.0 for v in obj.bounding_box]


def _safe(name: str) -> str:
    """A name AEDT accepts for an object, net or port: letters, digits and underscores, starting with a letter."""
    cleaned = re.sub(r'[^A-Za-z0-9_]', '_', str(name)).strip('_') or 'obj'
    if cleaned[0].isalpha():
        return cleaned
    return f'n_{cleaned}'


def _vertex_xy(oed, vid: int, pos: dict) -> Point:
    """An AEDT vertex's x-y position (um), read from AEDT once and kept in `pos` (vertex id -> Point)."""
    if vid not in pos:
        xyz = oed.GetVertexPosition(vid)
        pos[vid] = Point(float(xyz[0]) * 1000.0, float(xyz[1]) * 1000.0)
    return pos[vid]


def _face_inner_point(oed, fid: int, pos: dict):
    """A point inside a face (um, x-y), found from its edges.

    The edge loops are polygonized and the loops that are holes of another are dropped. Returns None for a face with
    no area in x-y (a side wall) or when the edges cannot be read.
    """
    from shapely.geometry import LineString, Polygon
    from shapely.ops import polygonize

    try:
        segs = []
        for eid in oed.GetEdgeIDsFromFace(fid):
            vids = [int(v) for v in oed.GetVertexIDsFromEdge(eid)]
            pts = [_vertex_xy(oed, v, pos) for v in vids]
            if len(pts) == 2:
                segs.append(LineString(pts))
        polys = [p for p in polygonize(segs) if p.area > 0]
    except Exception:  # noqa: BLE001 - only a tighter test: without it the vertices decide
        return None
    holes = [Polygon(r) for p in polys for r in p.interiors]
    face = [p for p in polys if not any(p.equals(h) for h in holes)]
    if not face:
        return None
    return max(face, key=lambda p: p.area).representative_point()


def _mesh_obj_name(entry: dict, fallback: str, taken) -> str:
    """A fine-mesh object's name, ``<object>_<metal|ground|gap>_lvl<X>``, made unique against `taken`.

    ``X`` is the band division from ``mesh_rules.plan``: 1 at the edge, 0 for a single band or no band. When the name
    is taken (cut regions, disjoint pieces, other layers) ``_2``, ``_3``, ... is appended. An entry without an object
    and a kind is named `fallback`.
    """
    if entry.get('obj') and entry.get('what'):
        base = _safe(f"{entry['obj']}_{entry['what']}_lvl{int(entry.get('lvl') or 0)}")
    else:
        base = fallback
    name, i = base, 1
    while name in taken:
        i += 1
        name = f'{base}_{i}'
    return name


# Voltage unit prefix (lower case) -> factor to volts.
_VOLT_UNITS = {'': 1.0, 'v': 1.0, 'mv': 1e-3, 'uv': 1e-6, 'kv': 1e3, 'nv': 1e-9}
# Capacitance unit -> the charge unit it gives with volts (fF * V = fC).
_CHARGE_UNITS = {'fF': 'fC', 'pF': 'pC', 'nF': 'nC', 'uF': 'uC'}


def _volts(value) -> float | None:
    """Read a voltage such as ``'1V'``, ``'500 mV'`` or ``'2'`` in volts; None when it is not a voltage."""
    m = re.fullmatch(r'\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*([a-zA-Zµ]*)\s*', str(value))
    if not m:
        return None
    unit = m.group(2).lower().replace('µ', 'u')
    if unit not in _VOLT_UNITS:
        return None
    return float(m.group(1)) * _VOLT_UNITS[unit]


def charges(cap: dict, volts: dict[str, float]) -> dict | None:
    """The charge on each net, ``Q_i = sum_j C_ij V_j``.

    Parameters
    ----------
    cap : dict
        A parsed capacitance matrix with ``nets``, ``matrix`` and ``unit`` (fF, pF, ...).
    volts : dict
        Net name -> voltage (V). A net not listed is at 0 V.

    Returns
    -------
    dict or None
        ``{'unit', 'voltages', 'values'}`` with the charges in the coulomb unit matching the matrix (fF * V = fC), or
        None without a matrix or voltages.
    """
    nets, matrix = cap.get('nets'), cap.get('matrix')
    if not nets or not matrix or not volts:
        return None
    net_volts = [volts.get(n, 0.0) for n in nets]
    unit = _CHARGE_UNITS.get(cap.get('unit') or 'fF', 'fC')
    return {'unit': unit, 'voltages': {n: x for n, x in zip(nets, net_volts)},
            'values': {n: sum(c * x for c, x in zip(row, net_volts)) for n, row in zip(nets, matrix)}}


def _q(value) -> str:
    """Quantity text as typed ('10nH', '2 fF') -> AEDT form ('10nH')."""
    return str(value).replace(' ', '').replace('µ', 'u')


def _library_copy(mats, name: str, source: str | None):
    """The AEDT material `name`: the project's own when it exists, else a copy of the library material `source` (all
    its properties) when there is one, else a new material."""
    if mats.exists_material(name):
        return mats[name]
    if source is not None and mats.exists_material(source):
        return mats.duplicate_material(source, name)
    return mats.add_material(name)


def _margins_um(m: dict) -> tuple[float, float]:
    """The vacuum box's x and y margins around the chip (um): margin_x / margin_y, else margin_xy (one margin for both
    axes)."""
    both_axes = float(m.get('margin_xy') or 0)
    mx = float(m['margin_x']) if m.get('margin_x') is not None else both_axes
    my = float(m['margin_y']) if m.get('margin_y') is not None else both_axes
    return mx, my


def _cap_settings(ss: dict) -> dict:
    """A Q3D / Q2D setup's capacitance ('Cap') solve settings."""
    return {
        'MaxPass': int(ss['max_passes']),
        'MinPass': int(ss['min_passes']),
        'MinConvPass': int(ss['min_converged']),
        'PerError': float(ss['percent_error']),
        'PerRefine': float(ss['percent_refinement']),
        'AutoIncreaseSolutionOrder': bool(ss.get('auto_increase_order')),
        'SolutionOrder': ss.get('solution_order') or 'High',
    }


def _set_solves(setup, ss: dict, solves) -> None:
    """Switch a Q3D / Q2D setup's solves on or off: `solves` is ((setup attribute, settings key), ...). The wanted ones
    are enabled before the others are disabled (AEDT needs at least one on)."""
    for attr, key in solves:
        if ss.get(key):
            setattr(setup, attr, True)
    for attr, key in solves:
        if not ss.get(key):
            setattr(setup, attr, False)


class Builder:
    """Builds the AEDT designs of one job, one ``build_<design>`` method per design kind.

    Parameters
    ----------
    job : dict
        The sim worker's job: ``design`` (the payload), ``settings`` (simSchema.js values), ``paths`` (GDS, AEDT
        project, results folder) and ``run`` (solve after building).
    log : callable
        Takes one log line.

    Notes
    -----
    The builder keeps what the steps of a build share: the GDS written for it, which GDS body each AEDT object came
    from, the fine-mesh regions, bands and gaps, the bumps of a chip stack and the warnings so far.
    """

    def __init__(self, job: dict, log):
        self.job = job
        self.log = log
        self.design = job['design']
        self.settings = job['settings']
        # In a chip stack (stack_sim.py) every layer row sits at its absolute height, its chip's face plus or minus
        # its elevation, so the metal, fine-mesh imprints, junction sheets and ports land on the right chip. With
        # "Include underbumps (UBM)" the bumps' underbump squares are metal of their chip, on layers of their own.
        self.design, model = stack_sim.with_underbumps(self.design, self.settings['model'])
        self.stack = stack_sim.info_of(self.design)
        self.model = stack_sim.resolve_model(model, self.design)
        if self.stack:
            self.settings = {**self.settings, 'model': self.model}
        self.bump_touch: dict[str, list[str]] = {}  # bump object -> the metal objects it touches (below, above)
        self.joined: dict[str, list[str]] = {}  # metal object -> the metal object it lies on (a stack's underbumps)
        self.paths = job['paths']
        self.run = bool(job.get('run'))
        self.warnings: list[str] = []
        self._renorm: list = []  # (port, impedance): renormalized in port_post_processing()
        self.scale = UNIT_TO_UM[self.design.get('units') or 'mm']
        self.gds: dict | None = None
        self.bands: dict[int, list[dict]] = {}  # GDS layer -> refinement bands (mesh_features.py)
        self.band_layers: dict[int, int] = {}  # metal GDS layer -> band GDS layer
        self.regions: dict[int, list[dict]] = {}  # fine-mesh regions on part of a metal body
        self.region_layers: dict[int, int] = {}
        self.gaps: dict[int, list[dict]] = {}  # fine-mesh gap regions (mesh_rules gap rules)
        self.gap_layers: dict[int, int] = {}
        self.obj_body: dict[str, dict] = {}  # AEDT object -> GDS body it came from
        self.last_app = None
        # The driven design being built ('drivenmodal' | 'driventerminal'); terminal ports refer to a conductor.
        self.driven_key = 'drivenmodal'
        self.metal: dict = {}
        self.obj_bbox: dict[str, list[float]] = {}

    def warn(self, msg: str) -> None:
        """Record a warning for the result and write it to the log."""
        self.warnings.append(msg)
        self.log(f'WARNING: {msg}')

    # ------------------------------------------------------------------ geometry

    def offset_um(self) -> tuple[float, float]:
        """Design -> AEDT shift: the imported part is centered on the origin."""
        ox, oy = (self.gds or {}).get('offset_um') or (0.0, 0.0)
        return ox, oy

    def chip_box_um(self) -> tuple[float, float, float, float]:
        """The chip outline ``(x0, y0, x1, y1)`` in the AEDT frame (um): the first chip's, else the design's bounds."""
        chips = self.design.get('chips') or []
        b = chips[0]['bounds'] if chips else self.design['bounds']
        ox, oy = self.offset_um()
        return b[0] * self.scale + ox, b[1] * self.scale + oy, b[2] * self.scale + ox, b[3] * self.scale + oy

    def layer_rows(self) -> list[dict]:
        """The layer-stack rows selected for import that have metal in the GDS; warns about the empty ones.

        Raises
        ------
        BuildError
            When no selected layer has metal.
        """
        rows = [r for r in self.model.get('layers') or [] if r.get('include')]
        present = set(self.gds['layers'])
        out = []
        for r in rows:
            if int(r['layer']) not in present:
                self.warn(f"Layer {r['layer']} has no metal in the GDS - skipped.")
                continue
            out.append(r)
        if not out:
            raise BuildError('No GDS layers are selected for import (Model & GDS -> Layer stack).')
        return out

    def substrate_material(self, app) -> str:
        """The substrate's AEDT material, created or updated from the model's values; returns its name.

        Silicon becomes ``cryo_silicon``, a copy of AEDT's library silicon (all its properties) with only the
        permittivity and loss tangent replaced. A value the model leaves blank is the preset's default (silicon 11.45 and
        1e-7, see ``stack_sim.SUBSTRATE_DEFAULTS``). Other presets are copied from their library
        material the same way, and ``'custom'`` is a fresh material.
        """
        m = self.model
        key = m.get('substrate_material') or 'custom'
        name = _safe(m.get('substrate_aedt_material') or ('cryo_silicon' if key == 'silicon' else f'substrate_{key}'))
        mat = _library_copy(app.materials, name, key if key != 'custom' else None)
        # Always reapplied, so a rebuild picks up changed values.
        default_eps, default_tan = stack_sim.SUBSTRATE_DEFAULTS.get(key, (11.45, 0.0))
        eps, tan = m.get('substrate_permittivity'), m.get('substrate_loss_tangent')
        mat.permittivity = float(eps or default_eps)
        mat.dielectric_loss_tangent = float(default_tan if tan is None or tan == '' else tan)
        # Optional properties from the material editor. None keeps the value the library material already has.
        for key, attr in (('substrate_conductivity', 'conductivity'),
                          ('substrate_mass_density', 'mass_density'),
                          ('substrate_thermal_conductivity', 'thermal_conductivity')):
            if m.get(key) is not None:
                setattr(mat, attr, float(m[key]))
        return name

    def chip_material(self, app, key: str) -> str:
        """The substrate of a chip of a stack: the model's substrate (its permittivity and loss) when it is of that
        material, else the library material of that name, else the model's substrate."""
        if key == (self.model.get('substrate_material') or 'silicon') or not app.materials.exists_material(key):
            return self.substrate_material(app)
        return key

    def metal_material(self, app, key: str) -> str:
        """The AEDT material of a metal preset (PEC for an unknown one), added with its conductivity if missing."""
        lib_name, sigma = METAL_MATERIALS.get(key, METAL_MATERIALS['pec'])
        if sigma is not None and not app.materials.exists_material(lib_name):
            mat = app.materials.add_material(lib_name)
            mat.conductivity = sigma
        return lib_name

    @property
    def use_box(self) -> bool:
        """Model & GDS > Vacuum box > Include vacuum box (on unless switched off)."""
        return self.model.get('include_vacuum_box') is not False

    @staticmethod
    def need_box(geo: dict, what: str) -> None:
        """Raise BuildError naming `what` when the model has no vacuum box."""
        if not geo.get('vacuum_box'):
            raise BuildError(f"{what} needs the vacuum box: tick 'Include vacuum box' (Model & GDS tab, Vacuum box).")

    def draw_substrate_and_box(self, app, with_box: bool) -> dict:
        """Draw the substrate and, with `with_box`, the vacuum box around it (a chip stack goes to draw_stack).

        Returns
        -------
        dict
            ``substrate`` (object name), plus ``vacuum_box`` and ``box_bounds`` (mm, low corner then high corner)
            when the box is drawn.
        """
        if self.stack:
            return self.draw_stack(app, with_box)
        m = self.model
        x0, y0, x1, y1 = self.chip_box_um()
        t = float(m['substrate_thickness'])
        # Substrate: chip top surface at z = 0, bottom at z = -t (um).
        sub = app.modeler.create_box(_mm([x0, y0, -t]), _mm([x1 - x0, y1 - y0, t]), name='substrate',
                                     material=self.substrate_material(app))
        out = {'substrate': sub.name}
        if with_box:
            mx, my = _margins_um(m)
            below = float(m['vacuum_below'])  # below the substrate bottom
            above = float(m['vacuum_above'])  # above the chip top surface
            lo = [x0 - mx, y0 - my, -t - below]
            hi = [x1 + mx, y1 + my, above]
            box = app.modeler.create_box(_mm(lo), _mm([h - l for h, l in zip(hi, lo)]),
                                         name='vacuum_box', material='vacuum')
            # Carving the substrate out of the box, instead of relying on material override, keeps the model valid
            # in HFSS, Q3D and Maxwell alike.
            app.modeler.subtract(box.name, [sub.name], keep_originals=True)
            out['vacuum_box'] = box.name
            out['box_bounds'] = _mm(lo) + _mm(hi)  # model units, compared with face centers
        return out

    # ------------------------------------------------------------------ chip stacks (stack_sim.py)

    def stack_material(self, app, sub: dict) -> str:
        """The AEDT material of a stack chip's substrate; returns its name.

        It is the model's substrate (``cryo_silicon``, ...) when the chip is of the Substrate section's material.
        Otherwise it is ``<material>_chip``, a copy of AEDT's library material of that name (a new material when there
        is none) with the chip material's own permittivity and loss tangent.
        """
        if sub['same_as_model']:
            return self.substrate_material(app)
        name = _safe(f"{sub['material']}_chip")
        mat = _library_copy(app.materials, name, sub['material'])
        mat.permittivity = float(sub['permittivity'])
        mat.dielectric_loss_tangent = float(sub['loss_tangent'])
        return name

    def draw_stack(self, app, with_box: bool) -> dict:
        """Draw a chip stack's substrates, gap fills and vacuum box; returns the same keys as draw_substrate_and_box.

        Each chip gets a substrate at its height over its outline (``substrate_L1`` at the bottom, ...). The gap
        between neighboring chips is filled with a dielectric when the Model & GDS tab asks for it. One vacuum box
        goes around everything, with every substrate and fill carved out of it.
        """
        m = self.model
        ox, oy = self.offset_um()
        subs = []
        for sub in m.get('stack_substrates') or []:
            x0, y0, x1, y1 = sub['rect_um']
            x0, x1, y0, y1 = x0 + ox, x1 + ox, y0 + oy, y1 + oy
            obj = app.modeler.create_box(_mm([x0, y0, sub['z0_um']]), _mm([x1 - x0, y1 - y0, sub['z1_um'] - sub['z0_um']]),
                                         name=f"substrate_L{sub['index'] + 1}", material=self.stack_material(app, sub))
            subs.append(obj.name)
            self.log(f"  {sub['label']}: substrate {obj.name}, {sub['material']}, z {sub['z0_um']:g} .. "
                     f"{sub['z1_um']:g} um" + (' (face down)' if sub['flipped'] else ''))
        fills = []
        for k, f in enumerate(stack_sim.gap_fills(self.design, m, self.scale)):
            name = 'gap_fill' if k == 0 else f'gap_fill_{k + 1}'
            mat = _library_copy(app.materials, name, None)
            mat.permittivity = float(f['permittivity'])
            mat.dielectric_loss_tangent = float(f['loss_tangent'])
            x0, y0, x1, y1 = f['rect_um']
            obj = app.modeler.create_box(_mm([x0 + ox, y0 + oy, f['z0_um']]),
                                         _mm([x1 - x0, y1 - y0, f['z1_um'] - f['z0_um']]), name=name, material=name)
            fills.append(obj.name)
            self.log(f"  gap between {' and '.join(f['between'])} filled: {name}, permittivity {f['permittivity']:g}")
        out = {'substrate': subs[0], 'substrates': subs, 'gap_fills': fills}
        if with_box:
            mx, my = _margins_um(m)
            x0, y0, x1, y1 = stack_sim.outline_um(self.design, self.scale)
            z_lo, z_hi = stack_sim.z_range_um(self.design)
            lo = [x0 + ox - mx, y0 + oy - my, z_lo - float(m['vacuum_below'])]
            hi = [x1 + ox + mx, y1 + oy + my, z_hi + float(m['vacuum_above'])]
            box = app.modeler.create_box(_mm(lo), _mm([h - l for h, l in zip(hi, lo)]), name='vacuum_box',
                                         material='vacuum')
            app.modeler.subtract(box.name, subs + fills, keep_originals=True)
            out['vacuum_box'] = box.name
            out['box_bounds'] = _mm(lo) + _mm(hi)
        return out

    def stack_parts(self, app, geo: dict, metal: dict) -> None:
        """Add a chip stack's bumps and hardstops, then carve the solids out of the gap fill.

        Each bump is a metal post from the lower chip's metal to the upper chip's, touching both
        (``stack_sim.bumps``). Each is its own object, because AEDT joins touching conductors. The bumps are listed
        under ``metal['bumps']`` and the metal each touches is kept in ``bump_touch``; a bump on ground is ground.
        Finally the metal, the bumps and the gap fine-mesh fills are carved out of the gap fill, so every point has
        one material.
        """
        if not self.stack:
            return
        posts = stack_sim.bumps(self.design, self.model, self.scale)
        stops = stack_sim.hardstops(self.design, self.model, self.scale)
        left_out = sum(1 for f in self.stack.get('fixtures') or [] if f.get('kind') == 'hardstop') - len(stops)
        if left_out:
            self.log(f'  {left_out} hardstop(s) left out of the model (spacers)')
        if stops:
            self.hardstop_posts(app, geo, stops)
        if posts:
            ox, oy = self.offset_um()
            mat = self.metal_material(app, self.model.get('bump_material') or 'pec')
            known = {n for names in metal.values() for n in names}
            names = []
            for b in posts:
                cx, cy = b['center_um'][0] + ox, b['center_um'][1] + oy
                h, size = b['z1_um'] - b['z0_um'], b['size_um']
                name = _safe(f"bump_{b['id']}")
                if b['shape'] == 'square':
                    obj = app.modeler.create_box(_mm([cx - size / 2, cy - size / 2, b['z0_um']]), _mm([size, size, h]),
                                                 name=name, material=mat)
                else:
                    obj = app.modeler.create_cylinder('Z', _mm([cx, cy, b['z0_um']]), _mm(size / 2), _mm(h),
                                                      num_sides=BUMP_VERTICES, name=name, material=mat)
                names.append(obj.name)
                touch = []
                # Probe just inside the metal below and above, else on its face, where a sheet (no thickness) lies.
                for zs in ((b['z0_um'] - 0.01, b['z0_um']), (b['z1_um'] + 0.01, b['z1_um'])):
                    for z in zs:
                        hit = [n for n in app.modeler.get_bodynames_from_position(_mm([cx, cy, z])) if n in known]
                        if hit:
                            touch.append(hit[0])
                            break
                self.bump_touch[obj.name] = touch
                self.obj_body[obj.name] = {'bbox_um': [cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2],
                                           'components': [], 'layer': None, 'bump': True,
                                           'is_ground': any(self.obj_body.get(n, {}).get('is_ground') for n in touch)}
            metal['bumps'] = names
            on_ground = sum(1 for n in names if self.obj_body[n]['is_ground'])
            loose = sum(1 for n in names if not self.bump_touch[n])
            self.log(f'  {len(names)} bump(s) as {mat} posts, {on_ground} on ground'
                     + (f', {loose} touching no metal' if loose else ''))
            if loose:
                self.warn(f'{loose} bump(s) touch no metal on either chip: nothing joins them to a conductor.')
        fills = geo.get('gap_fills') or []
        if fills:
            keep = set(fills) | set(geo.get('substrates') or []) | {geo.get('vacuum_box')}
            tools = [n for n in app.modeler.object_names
                     if n not in keep and getattr(app.modeler[n], 'model', True) and self._is_solid(app, n)]
            for f in fills if tools else []:
                app.modeler.subtract(f, tools, keep_originals=True)

    def hardstop_posts(self, app, geo: dict, stops: list[dict]) -> None:
        """Add the hardstops a simulation region keeps (``stack_sim.hardstops``) as silicon posts.

        The posts are ``hardstop_silicon``, a copy of the library silicon with the hardstops' permittivity and loss
        tangent. They run from the lower chip's substrate to the upper chip's metal and are carved out of the vacuum
        box. stack_parts carves them, with the other solids, out of a gap fill.
        """
        ox, oy = self.offset_um()
        mat = _library_copy(app.materials, 'hardstop_silicon', 'silicon')
        mat.permittivity = float(stops[0]['permittivity'])
        mat.dielectric_loss_tangent = float(stops[0]['loss_tangent'])
        names = []
        for b in stops:
            cx, cy = b['center_um'][0] + ox, b['center_um'][1] + oy
            h, size = b['z1_um'] - b['z0_um'], b['size_um']
            name = _safe(f"hardstop_{b['id']}")
            if b['shape'] == 'square':
                obj = app.modeler.create_box(_mm([cx - size / 2, cy - size / 2, b['z0_um']]), _mm([size, size, h]),
                                             name=name, material='hardstop_silicon')
            else:
                obj = app.modeler.create_cylinder('Z', _mm([cx, cy, b['z0_um']]), _mm(size / 2), _mm(h),
                                                  num_sides=BUMP_VERTICES, name=name, material='hardstop_silicon')
            names.append(obj.name)
        if geo.get('vacuum_box'):
            app.modeler.subtract(geo['vacuum_box'], names, keep_originals=True)
        self.log(f'  {len(names)} hardstop(s) as silicon posts')

    @staticmethod
    def _is_solid(app, name: str) -> bool:
        """Whether an AEDT object has volume: its bounding box has extent in x, y and z."""
        b = app.modeler[name].bounding_box
        return all(b[i + 3] - b[i] > 1e-12 for i in range(3))

    def net_groups(self, objs: list[str]) -> list[list[str]]:
        """The objects grouped into conductors, each group in the order of `objs`.

        A bump and the metal it touches are one conductor, and so is metal lying on metal (``joined``). Without
        either, every object is a group of its own.
        """
        parent = {n: n for n in objs}

        def root(n):
            """The group representative of `n`, with path halving (union-find)."""
            while parent[n] != n:
                parent[n] = parent[parent[n]]
                n = parent[n]
            return n

        for bump, touch in [*self.bump_touch.items(), *self.joined.items()]:
            for n in touch:
                if bump in parent and n in parent:
                    parent[root(n)] = root(bump)
        groups: dict[str, list[str]] = {}
        for n in objs:
            groups.setdefault(root(n), []).append(n)
        return list(groups.values())

    def import_layer(self, app, layer: int, elevation: float, thickness: float, prefix: str) -> list[str]:
        """Import one GDS layer at `elevation` with `thickness` (um) and name its bodies ``<prefix>_1``, ...

        Raises
        ------
        BuildError
            When the import produces nothing or its bodies cannot be separated.
        """
        before = set(app.modeler.object_names)
        ok = app.import_gds_3d(self.paths['gds'], {int(layer): (elevation, thickness)}, units='um', import_method=1)
        new = sorted(set(app.modeler.object_names) - before)
        if not ok or not new:
            raise BuildError(f'GDS import of layer {layer} produced no objects.')
        if len(new) > 1:
            # GDS can split one conductor into touching fragments (vertex limit, hole cuts). Uniting the layer and
            # splitting it back into connected bodies rejoins the fragments and keeps separate conductors separate.
            united = app.modeler.unite(new)
            parts = app.modeler.separate_bodies(united)
            if not parts:
                raise BuildError(f'Could not separate the bodies of GDS layer {layer} after import.')
            new = sorted(o.name for o in parts)
        names = []
        for i, n in enumerate(new, 1):
            obj = app.modeler[n]
            obj.name = f'{prefix}_{i}'
            names.append(obj.name)
        return names

    @staticmethod
    def layer_thickness_um(row: dict) -> float:
        """The layer's thickness (um) as the user set it. A thickness of 0 is kept: the layer is a sheet.

        A blank 2D sheet is 0 and a blank 3D solid is refused, because the app has no thickness of its own
        (sim_thickness).
        """
        try:
            return sim_thickness.layer_um(row)
        except sim_thickness.MissingThickness as exc:
            raise BuildError(str(exc)) from exc

    @classmethod
    def layer_solid(cls, row: dict) -> bool:
        """Whether a layer is a 3D solid: not modeled as a 2D sheet and not 0 thick (always a sheet)."""
        return (row.get('model') or 'solid') == 'solid' and cls.layer_thickness_um(row) > 0

    def layer_top_z(self, row: dict | None) -> float:
        """The height (um) of the in-plane sheets that bridge this layer's metal, such as junctions and lumped ports.

        For a solid layer this is its top surface, so the sheet edges lie on the conductors' top edges. For a 2D
        layer it is the sheet plane. On a flipped chip of a stack (``down``) the metal's exposed face is its
        underside, at its resolved elevation.
        """
        if row is None:
            return 0.0
        z = float(row.get('elevation') or 0)
        if row.get('down'):
            return z
        if self.layer_solid(row):
            return z + self.layer_thickness_um(row)
        return z

    def layer_mid_z(self, row: dict | None) -> float:
        """The mid-height (um) of a solid layer, or the sheet plane of a 2D one, where a wave port is centered."""
        if row is None:
            return 0.0
        z = float(row.get('elevation') or 0)
        if self.layer_solid(row):
            return z + self.layer_thickness_um(row) / 2
        return z

    def match_body(self, app, obj_name: str, layer: int) -> dict | None:
        """The GDS body (``gds_export._bodies``) an imported object came from, or None when none matches.

        It is the body on the object's layer with the closest bounding box, within 1 % of the object's size.
        """
        b = _bbox_um(app.modeler[obj_name])
        box = [b[0], b[1], b[3], b[4]]
        bodies = self.gds.get('bodies') or {}
        best, best_d = None, float('inf')
        for body in bodies.get(layer) or bodies.get(str(layer)) or []:
            d = sum(abs(p - q) for p, q in zip(box, body['bbox_um']))
            if d < best_d:
                best, best_d = body, d
        span = max(box[2] - box[0], box[3] - box[1], 1e-9)
        if best and best_d < 0.01 * span + 1e-3:
            return best
        return None

    def import_metal(self, app, tool: str) -> dict:
        """Import every selected layer and make it a conductor for `tool` (``'hfss'``, ``'q3d'`` or ``'maxwell'``).

        Solid layers (the default model, with the thickness the user sets) are 3D metal on top of the substrate. 2D
        sheets are PEC or finite-conductivity boundaries in HFSS and thin conductors in Q3D. Returns
        ``{row name: [object names]}``.
        """
        by_layer = {}
        for row in self.layer_rows():
            solid = self.layer_solid(row)
            thickness_um = self.layer_thickness_um(row)
            prefix = _safe(row.get('name') or f"metal_L{row['layer']}")
            names = self.import_layer(app, row['layer'], float(row.get('elevation') or 0),
                                      thickness_um if solid else 0.0, prefix)
            by_layer[prefix] = names
            for n in names:
                body = self.match_body(app, n, int(row['layer']))
                if body is None:
                    self.warn(f'{n}: no matching GDS body - treated as a signal conductor.')
                else:
                    self.obj_body[n] = {**body, 'layer': int(row['layer'])}
            mat = self.metal_material(app, row.get('material') or 'pec')
            n_ground = sum(1 for n in names if self.obj_body.get(n, {}).get('is_ground'))
            self.log(f"  layer {row['layer']}: {len(names)} {'solid' if solid else 'sheet'}(s) as {prefix}_*, {mat}"
                     + (f', {thickness_um * 1000:g} nm thick' if solid else '') + f', {n_ground} ground body(ies)')
            self.make_conductor(app, tool, row, names, prefix)
        self.join_stacked_metal(by_layer)
        return by_layer

    def join_stacked_metal(self, by_layer: dict) -> None:
        """Join metal lying on other metal into one conductor, like a bump and what it touches (net_groups).

        This is a stack's underbumps: ``gds_export._join_below`` records on each such body which body it is ``on``.
        """
        names = [n for group in by_layer.values() for n in group]
        for n in names:
            on = (self.obj_body.get(n) or {}).get('on')
            if not on:
                continue
            body = (self.gds.get('bodies') or {}).get(on[0]) or (self.gds.get('bodies') or {}).get(str(on[0])) or []
            want = body[on[1]]['bbox_um'] if on[1] < len(body) else None
            hit = [m for m in names if m != n and self.obj_body.get(m, {}).get('layer') == int(on[0])
                   and self.obj_body[m].get('bbox_um') == want]
            if hit:
                self.joined[n] = hit[:1]

    def make_conductor(self, app, tool: str, row: dict, names: list[str], prefix: str) -> None:
        """Give the layer's objects their metal material (solids) or conductor boundary (sheets)."""
        if not names:
            return
        mat = self.metal_material(app, row.get('material') or 'pec')
        if self.layer_solid(row):
            for n in names:
                app.modeler[n].material_name = mat
        elif tool == 'hfss':
            if mat == 'pec':
                app.assign_perfect_e(names, name=f'PerfE_{prefix}')
            else:
                app.assign_finite_conductivity(names, material=mat, name=f'FiniteCond_{prefix}')
        elif tool == 'q3d':
            # Q3D's thin conductor needs a thickness: a 0 nm sheet gets 1 nm.
            t_nm = self.layer_thickness_um(row) * 1000 or 1.0
            app.assign_thin_conductor(names, material=mat if mat != 'pec' else 'copper',
                                      thickness=f'{t_nm:g}nm', name=f'Thin_{prefix}')
        else:  # maxwell
            self.warn(f"Maxwell does not treat 2D sheets as conductors: layer {row['layer']} ({prefix}) "
                      'is imported as geometry only. Model it as a 3D solid to carry current.')

    def ground_objects(self, metal: dict) -> list[str]:
        """The bodies that contain ground-plane metal or anything connected to it, decided by geometry, not size."""
        return [n for names in metal.values() for n in names if self.obj_body.get(n, {}).get('is_ground')]

    def metal_mesh(self, app, metal: dict) -> None:
        """Apply the user's fine-mesh rules (Simulate page, Fine mesh) as surface length meshes.

        A rule meshes a whole object when its selection is a whole body, otherwise the faces inside the selection's
        outline, imprinted on the body. On the ground plane it meshes only inside the rule's band, imprinted on the
        plane, which stays one body.
        """
        self._mesh_names = set()  # this design's mesh operation names
        groups: dict[float, list[str]] = {}
        for names in metal.values():
            for n in names:
                body = self.obj_body.get(n) or {}
                if not body.get('is_ground') and body.get('mesh_um'):
                    groups.setdefault(body['mesh_um'], []).append(n)
        for i, (length, objs) in enumerate(sorted(groups.items()), 1):
            app.mesh.assign_length_mesh(objs, inside_selection=False, maximum_length=f'{length}um',
                                        maximum_elements=None, name=f'mesh_signal_{i}')
            self.log(f'  mesh: {length:g} um on {len(objs)} signal body(ies)')
        signal = [n for names in metal.values() for n in names if not self.obj_body.get(n, {}).get('is_ground')]
        self.imprint_mesh(app, self.regions, 'region_gds', self.region_layers, signal, 'metal', 'mesh_metal_region')
        self.ground_bands(app, metal)

    def ground_bands(self, app, metal: dict) -> None:
        """Imprint each ground band on the ground plane and put a length mesh on the plane's faces inside it.

        A band is the plane's metal inside it (``mesh_rules._ground_strips``). The plane stays one body, so it stays
        one conductor: a terminal port's reference is the plane, not its strips.

        Notes
        -----
        In AEDT 2025 R2 the imprinted faces mesh as finely as strips cut from the plane would, and the rest of the
        plane stays coarse. A length mesh on non-model copies of the strips
        is accepted but ignored, giving the same mesh as no band at all.
        """
        if not self.bands or not self.paths.get('band_gds'):
            return
        self.imprint_mesh(app, self.bands, 'band_gds', self.band_layers, self.ground_objects(metal), 'ground',
                          'mesh_ground_band')

    def gap_mesh(self, app, geo: dict, tool: str) -> None:
        """Apply the gap fine-mesh rules.

        On a solid metal layer the gap becomes a vacuum object as thick as the metal, cut out of the vacuum box, with
        a length mesh. HFSS meshes inside it, for the fields in the gap. Q3D meshes its faces instead (the substrate
        in the gap and the metal walls on either side), because Q3D's capacitance mesh lives on surfaces and
        interfaces.

        On a 2D sheet layer lying on the substrate in HFSS, the gap's outline is imprinted on the substrate's top face
        and its faces inside get a length mesh, with no object for the gap. In AEDT 2025 R2 this gives the same
        mesh as a sheet over the gap.

        Elsewhere (Q3D, or a sheet above the substrate) a sheet covers the gap, with no boundary, as plain model
        geometry with a surface length mesh.
        """
        if not self.gaps or not self.paths.get('gap_gds'):
            return
        import shapely.geometry as sg

        rows = {int(r['layer']): r for r in self.layer_rows()}
        k = 0
        for layer, entries in sorted(self.gaps.items()):
            layer = int(layer)
            row = rows.get(layer)
            if row is None or layer not in self.gap_layers:
                continue
            prefix = _safe(row.get('name') or f"metal_L{row['layer']}")
            solid = self.layer_solid(row)
            z = float(row.get('elevation') or 0)
            t = self.layer_thickness_um(row) if solid else 0.0
            if not solid and tool == 'hfss' and abs(z) < 1e-9 and geo.get('substrate'):
                self.imprint_mesh(app, {layer: entries}, 'gap_gds', self.gap_layers, [geo['substrate']], 'gap',
                                  f'mesh_gap_L{layer}', on=[geo['substrate']])
                continue
            before = set(app.modeler.object_names)
            app.import_gds_3d(self.paths['gap_gds'], {self.gap_layers[layer]: (z, t)}, units='um', import_method=1)
            objs = sorted(set(app.modeler.object_names) - before)
            if not objs:
                self.warn(f'Gap fine-mesh import produced nothing on layer {layer} - no gap refinement.')
                continue
            by_len: dict[float, list[str]] = {}
            names = []
            for n in objs:
                b = _bbox_um(app.modeler[n])
                box_n = sg.box(b[0], b[1], b[3], b[4])
                entry = max(entries, key=lambda e: box_n.intersection(e['polygon']).area)
                k += 1
                name = _mesh_obj_name(entry, f'{prefix}_gap{k}', set(app.modeler.object_names) - {n})
                obj = app.modeler[n]
                obj.name = name
                if solid:
                    obj.material_name = 'vacuum'
                names.append(name)
                by_len.setdefault(entry['mesh_um'], []).append((name, entry.get('rule')))
            if solid and geo.get('vacuum_box'):
                # One vacuum, not two overlapping: the fill takes its part of the box.
                app.modeler.subtract(geo['vacuum_box'], names, keep_originals=True)
            for i, (length, items) in enumerate(sorted(by_len.items()), 1):
                inside = solid and tool != 'q3d'
                app.mesh.assign_length_mesh([n for n, _ in items], inside_selection=inside,
                                            maximum_length=f'{length}um', maximum_elements=None,
                                            name=f'mesh_gap_L{layer}_{i}')
                rules = sorted({r for _, r in items if r})
                self.log(f"  mesh: {length:g} um {'inside' if inside else 'on'} {len(items)} gap "
                         f"{'vacuum fill(s), ' + format(t * 1000, 'g') + ' nm thick' if solid else 'sheet(s)'}"
                         + (f" ({', '.join(rules)})" if rules else '') + f' (layer {layer})')

    def imprint_mesh(self, app, items: dict, gds_key: str, layer_map: dict, candidates: list[str], what: str,
                     prefix: str, on: list[str] | None = None) -> None:
        """Imprint each item's outline on the target objects and put a length mesh on their faces inside it.

        The outlines come from a GDS written for the purpose (``self.paths[gds_key]``). The targets stay single
        objects; they only gain the outline as edges. `on` names the targets directly (the substrate under a gap);
        otherwise they are the layer's bodies among `candidates`.
        """
        if not items or not self.paths.get(gds_key):
            return
        rows = {int(r['layer']): r for r in self.layer_rows()}
        oed = app.modeler.oeditor
        k = 0
        for layer, entries in sorted(items.items()):
            layer = int(layer)
            row = rows.get(layer)
            targets = list(on) if on else [n for n in candidates if (self.obj_body.get(n) or {}).get('layer') == layer]
            if what == 'metal':  # only the bodies a region actually lies on
                import shapely.geometry as sg

                def hits(n):
                    b = _bbox_um(app.modeler[n])
                    return any(sg.box(b[0], b[1], b[3], b[4]).intersects(e['polygon']) for e in entries)

                targets = [n for n in targets if hits(n)]
            if row is None or not targets or layer not in layer_map:
                continue
            z, t = float(row.get('elevation') or 0), self.layer_thickness_um(row)
            # A solid tool a little taller than the metal cuts through its top and bottom faces without sharing a
            # face with them.
            elev, thick = (z - 0.05, t + 0.1) if self.layer_solid(row) else (z, 0.0)
            before = set(app.modeler.object_names)
            app.import_gds_3d(self.paths[gds_key], {layer_map[layer]: (elev, thick)}, units='um', import_method=1)
            tools = sorted(set(app.modeler.object_names) - before)
            if not tools:
                self.warn(f'Fine-mesh {what} outline import produced nothing on layer {layer} - skipped.')
                continue
            app.modeler.imprint(targets, tools, keep_originals=False)
            leftover = [n for n in tools if n in app.modeler.object_names]
            if leftover:
                app.modeler.delete(leftover)
            # A face lies inside an outline when all its vertices are inside and, for a horizontal face, a point
            # inside the face is too. The vertices alone cannot tell a band ring from the core it encloses, whose
            # vertices all lie on the ring's inner edge. Where outlines overlap (neighboring rules' bands), each
            # shared face goes to the finest mesh only, not to several length meshes.
            pos: dict[int, Point] = {}
            inner: dict[int, Point | None] = {}
            face_ids = [int(f) for n in targets for f in oed.GetFaceIDs(n)]
            taken: set[int] = set()
            for entry in sorted(entries, key=lambda e: e['mesh_um']):
                poly = entry['polygon'].buffer(0.1)
                faces = []
                for fid in face_ids:
                    if fid in taken:
                        continue
                    vids = [int(v) for v in oed.GetVertexIDsFromFace(fid)]
                    if not vids:
                        continue
                    for vid in vids:
                        _vertex_xy(oed, vid, pos)
                    if fid not in inner:
                        inner[fid] = _face_inner_point(oed, fid, pos)
                    if all(poly.contains(pos[v]) for v in vids) and (inner[fid] is None or poly.contains(inner[fid])):
                        faces.append(fid)
                if not faces:
                    self.warn(f'No {what} faces found inside a fine-mesh outline on layer {layer}.')
                    continue
                taken.update(faces)
                k += 1
                # Named after what it meshes (mesh_Q1_ground_lvl1) when the plan says so.
                name = _mesh_obj_name({**entry, 'obj': f"mesh_{entry['obj']}"} if entry.get('obj') else entry,
                                      f'{prefix}_{k}', self.__dict__.setdefault('_mesh_names', set()))
                self._mesh_names.add(name)
                app.mesh.assign_length_mesh(faces, inside_selection=False, maximum_length=f"{entry['mesh_um']}um",
                                            maximum_elements=None, name=name)
                self.log(f"  mesh: {entry['mesh_um']:g} um on {len(faces)} {what} face(s)"
                         + (f" ({entry['rule']})" if entry.get('rule') else '') + f' (layer {layer})')

    def junction_rows(self) -> list[dict]:
        """The GDS junctions, each with its Lj, Cj and Rj from the Model tab (Lj = 10 nH, with a warning, when unset)."""
        rows = {r['key']: r for r in self.model.get('junctions') or []}
        out = []
        for j in self.gds['junctions']:
            rk = j.get('row_key') or j['key']
            row = rows.get(rk)
            if row is None:
                self.warn(f"No junction settings for {rk} - using Lj=10nH.")
                row = {'lj': '10nH', 'cj': '0fF', 'rj': ''}
            out.append({**j, **{k: v for k, v in row.items() if k in ('lj', 'cj', 'rj')}})
        return out

    def junction_port_frequency(self) -> tuple[float, str] | None:
        """The frequency the junction ports' impedance is evaluated at, as ``(GHz, where it came from)``.

        It is the driven setup's "Junction port impedance at" setting (``junction_freq``) when filled in, the
        frequency the chip really works at. Otherwise it is the solution frequency, the adaptive-mesh frequency that
        is often set higher. A ``junction_freq`` that is not a positive number is ignored with a warning, once per
        design. Returns None without either.
        """
        if hasattr(self, '_jj_freq'):
            return self._jj_freq
        self._jj_freq = self._pick_junction_frequency()
        return self._jj_freq

    def _pick_junction_frequency(self) -> tuple[float, str] | None:
        """Work out junction_port_frequency's answer from the driven settings (uncached)."""
        dm = self.settings.get(self.driven_key) or {}
        raw = dm.get('junction_freq')
        if raw is not None and str(raw).strip() != '':
            try:
                f = float(raw)
                if f > 0:
                    return f, 'junction frequency'
            except (TypeError, ValueError):
                pass
            self.warn(f'"Junction port impedance at" is {raw!r}, not a positive frequency in GHz - '
                      'using the solution frequency instead.')
        try:
            return float(dm['solution_freq']), 'solution frequency'
        except (KeyError, TypeError, ValueError):
            return None

    def junction_port_impedance(self, i: int, j: dict) -> str | None:
        """The complex impedance of junction `i` as a lumped port, as AEDT text (``'93.1+290.6j ohm'``).

        It is the parallel Lj || Cj || Rj at the junction frequency (see junction_port_frequency). Returns None, and
        the port stays 50 ohm, without a frequency, or with a warning when the values give no usable impedance.
        """
        freq = self.junction_port_frequency()
        if freq is None:
            return None
        f_ghz = freq[0]
        try:
            return impedance_text(junction_impedance(j.get('lj'), j.get('cj'), j.get('rj'), f_ghz))
        except ValueError as exc:
            self.warn(f'Junction port JJport{i}: {exc} - its impedance stays 50 ohm.')
            return None

    def import_junctions(self, app, mode: str, per_junction: bool = True) -> list[dict]:
        """Import the junction sheets as lumped RLC boundaries or lumped ports.

        Parameters
        ----------
        app
            The pyaedt HFSS application.
        mode : str
            The default kind, ``'rlc'`` or ``'port'``. A port's impedance is the junction's complex Lj || Cj || Rj
            at the junction frequency.
        per_junction : bool
            Whether a junction's own ``as`` (``'port'`` or ``'rlc'``) overrides `mode`, so both kinds can share one
            design. Eigenmode passes ``'rlc'`` and False.

        Returns
        -------
        list of dict
            ``[{key, sheet, line, lj_var, cj_var, mesh_um, mode}]``, which EPR uses.
        """
        junctions = self.junction_rows()
        if not junctions:
            return []
        rows = {int(r['layer']): r for r in self.model.get('layers') or []}
        heights = [self.layer_top_z(rows.get(int(j['layer']))) for j in junctions]
        if len(set(heights)) > 1 and not self.stack:
            self.warn(f'Junctions sit on layers at different heights; all are imported at z = {min(heights)} um.')
            heights = [min(heights)] * len(heights)
        # In a chip stack the junction layer is imported once per height, because each chip's junctions face the gap
        # at their metal's exposed face. Each height keeps the sheets of its own junctions.
        pools: dict[float, list[str]] = {}
        for z in sorted(set(heights)):
            before = set(app.modeler.object_names)
            ok = app.import_gds_3d(self.paths['gds'], {self.gds['junction_layer']: (z, 0)}, units='um', import_method=1)
            new = sorted(set(app.modeler.object_names) - before)
            if not ok or not new:
                raise BuildError('GDS import of the junction layer produced no objects.')
            pools[z] = new

        # Match imported sheets to junctions by bounding-box center.
        out = []
        for i, j in enumerate(junctions, 1):
            z = heights[i - 1]
            remaining = pools[z]
            cx, cy = j['center_um']

            def dist(n):
                """Distance (um) from the center of sheet `n` to the junction's center."""
                b = _bbox_um(app.modeler[n])
                return math.hypot((b[0] + b[3]) / 2 - cx, (b[1] + b[4]) / 2 - cy)

            if not remaining:
                self.warn(f"No imported sheet left for junction {j['key']}.")
                break
            sheet = min(remaining, key=dist)
            remaining.remove(sheet)
            obj = app.modeler[sheet]
            obj.name = f"JJ{i}_{_safe(j['element'] if j['component'] == 'jj' else j['component'])}"[:60]
            b = _bbox_um(obj)
            dx, dy = b[3] - b[0], b[4] - b[1]
            axis = j.get('direction') or 'auto'
            if axis == 'auto':
                axis = 'x' if dx >= dy else 'y'
            mx, my = (b[0] + b[3]) / 2, (b[1] + b[4]) / 2
            if j.get('line_um'):
                # Drawn junction: across its gap, along the wire (any angle).
                (x0, y0), (x1, y1) = j['line_um']
                start, end = [x0, y0, z], [x1, y1, z]
            elif axis == 'x':
                start, end = [b[0], my, z], [b[3], my, z]
            else:
                start, end = [mx, b[1], z], [mx, b[4], z]
            start, end = _mm(start), _mm(end)

            # Per junction: its own choice, else the default for this design.
            jmode = (j.get('as') if per_junction else None) or mode
            lj, cj, rj = f'Lj{i}', f'Cj{i}', f'Rj{i}'
            # An empty or zero Lj means no inductor: a plain resistor or capacitor, such as a 50 ohm termination.
            try:
                has_l = inductance_h(j.get('lj')) is not None
            except ValueError:  # unreadable text is passed on as typed; AEDT and the port impedance report it
                has_l = True
            if has_l:
                app[lj] = _q(j['lj'])
            app[cj] = _q(j.get('cj') or '0fF')
            has_r = bool(str(j.get('rj') or '').strip())
            if has_r:
                app[rj] = _q(j['rj'])
            has_c = _q(j.get('cj') or '0').rstrip('fFpPnNuUmM') not in ('0', '0.0', '')

            if jmode == 'port' and self.terminal:
                # The junction's terminal refers to the metal at the end of its line (ground for a junction to
                # ground), and its impedance is the terminal's renormalizing impedance.
                z_text = self.junction_port_impedance(i, j)
                ref = self.terminal_reference(app, [v * 1000.0 for v in start], [v * 1000.0 for v in end],
                                              f'Junction port JJport{i}')
                jp = app.lumped_port(assignment=obj.name, reference=ref, impedance=50, renormalize=True,
                                     name=f'JJport{i}')
                if not jp:
                    raise BuildError(f'Could not create the terminal port of junction {obj.name}.')
                if z_text:
                    self.terminal_impedance(app, f'JJport{i}', z_text)
                self.log(f"  JJport{i}: terminal, reference {', '.join(ref)}" + (f', impedance {z_text}' if z_text else ''))
            elif jmode == 'port':
                z_text = self.junction_port_impedance(i, j)
                jp = app.lumped_port(assignment=obj.name, integration_line=[start, end], impedance=50,
                                     renormalize=False, name=f'JJport{i}')
                if z_text and jp:
                    # pyaedt only writes real impedances ("50ohm"), so the complex one is set on the port directly.
                    jp.props['Impedance'] = z_text
                    jp.update()
                    f_ghz, src = self.junction_port_frequency()
                    self.log(f"  JJport{i}: impedance {z_text} (Lj {_q(j['lj']) if has_l else 'none'} || Cj "
                             f"{_q(j.get('cj') or '0fF')}" + (f" || Rj {_q(j['rj'])}" if has_r else '')
                             + f" at {f_ghz:g} GHz" + ('' if src == 'solution frequency' else ', junction frequency')
                             + ')')
                self.renorm_later(jp, z_text or 50)
            else:
                if not (has_l or has_r or has_c):
                    raise BuildError(f'Junction {j.get("label") or obj.name} has no Lj, Cj or Rj: give it at least one.')
                bnd = app.assign_lumped_rlc_to_sheet(obj.name, start_direction=[start, end], name=f'RLC_JJ{i}',
                                                     rlc_type='Parallel', inductance=1e-9)
                if not bnd:
                    raise BuildError(f'Could not create the lumped RLC for {obj.name}.')
                # Each props write is an AEDT edit that must leave R, L or C on, so C and R go first, then L or none.
                if has_c:
                    bnd.props['UseCap'] = True
                    bnd.props['Capacitance'] = cj
                if has_r:
                    bnd.props['UseResist'] = True
                    bnd.props['Resistance'] = rj
                if has_l:
                    bnd.props['Inductance'] = lj
                else:
                    bnd.props['UseInduct'] = False
                bnd.update()
            line = app.modeler.create_polyline([start, end], name=f'JJline{i}')
            line.model = False  # reference line for pyEPR, not geometry
            out.append({'key': j['key'], 'sheet': obj.name, 'line': line.name, 'lj_var': lj if has_l else None, 'cj_var': cj,
                        'mesh_um': j.get('mesh_um'), 'mode': jmode})
        if len(pools) > 1:  # delete the sheets each height imported for the junctions of the other heights
            extra = [n for names in pools.values() for n in names if n in app.modeler.object_names]
            if extra:
                app.modeler.delete(extra)
        for m, label in (('port', 'lumped ports'), ('rlc', 'lumped RLC')):
            n = sum(1 for o in out if o['mode'] == m)
            if n:
                self.log(f'  {n} junction(s) as {label}')
        return out

    def add_ports(self, app, rows: list[dict]) -> list[str]:
        """Add the lumped ports of the driven tab's port table; returns their names.

        Each row gives a position (mm, design coordinates), a direction (``'+x'``, ``'-x'``, ``'+y'``, ``'-y'``), a
        width and a gap (um). The port sheet spans the gap from the position in that direction.
        """
        if not rows:
            return []
        z = self.layer_top_z(self.layer_rows()[0])
        ox, oy = self.offset_um()
        names = []
        for row in rows:
            x = float(row['x']) * 1000 + ox  # mm (design coords) -> um, centered
            y = float(row['y']) * 1000 + oy
            w = float(row['width'])
            g = float(row['gap'])
            d = row.get('direction') or '+x'
            if d == '+x':
                origin, sizes, end = [x, y - w / 2, z], [g, w], [x + g, y, z]
            elif d == '-x':
                origin, sizes, end = [x - g, y - w / 2, z], [g, w], [x - g, y, z]
            elif d == '+y':
                origin, sizes, end = [x - w / 2, y, z], [w, g], [x, y + g, z]
            else:
                origin, sizes, end = [x - w / 2, y - g, z], [w, g], [x, y - g, z]
            name = _safe(row.get('name') or f'Port{len(names) + 1}')
            rect = app.modeler.create_rectangle(app.PLANE.XY, _mm(origin), _mm(sizes), name=f'{name}_sheet')
            if self.terminal:
                ref = self.terminal_reference(app, [x, y, z], end, f'Port {name}')
                port = app.lumped_port(assignment=rect.name, reference=ref, impedance=float(row.get('impedance') or 50),
                                       renormalize=True, name=name)
            else:
                impedance = float(row.get('impedance') or 50)
                port = app.lumped_port(assignment=rect.name, integration_line=[_mm([x, y, z]), _mm(end)],
                                       impedance=impedance, renormalize=False, name=name)
                self.renorm_later(port, impedance)
            if not port:
                raise BuildError(f'Could not create lumped port {name}.')
            names.append(name)
        self.log(f'  {len(names)} lumped port(s)')
        return names

    def add_design_ports(self, app, geo: dict) -> list[str]:
        """Add the ports drawn on the design (``services/ports.py``); returns their names.

        Lumped-port sheets lie in the metal plane and wave ports on the vacuum box's faces. Each port is renormalized
        to its impedance and de-embedded as set.

        Raises
        ------
        BuildError
            For a port with a validation error, a wave port that is not on the box face or misses its metal in z, or
            a port AEDT does not create.
        """
        items = self.design.get('ports') or []
        if not items:
            return []
        bad = [f"{p['name']}: {p['error']}" for p in items if p.get('error')]
        if bad:
            raise BuildError('Fix these ports first (Ports panel on the Simulate page): ' + ' | '.join(bad))
        rows = {int(r['layer']): r for r in self.layer_rows()}
        ox, oy = self.offset_um()

        def xy(pt):
            """A design-unit point in the AEDT frame (um), centered like the GDS."""
            return [pt[0] * self.scale + ox, pt[1] * self.scale + oy]

        bounds = geo.get('box_bounds')  # only the wave ports stand on it
        bx0, by0, bz0, bx1, by1, bz1 = [v * 1000.0 for v in bounds] if bounds else (0.0,) * 6  # um
        names = []
        for p in items:
            name = _safe(p['name'])
            fine_face = None
            ref = None  # a terminal port's reference conductors (logged: AEDT's GUI does not list them)
            # A length mesh on the port sheet only when switched on; when off, Ansys meshes it itself. The default is
            # on for wave ports and off for lumped ports.
            mesh_on = bool(p.get('mesh_on', p['kind'] == 'wave')) and bool(p.get('mesh_um'))
            # A lumped port lies on the metal's top surface; a wave port is centered on the metal.
            row = rows.get(int(p['layer']))
            z = self.layer_top_z(row) if p['kind'] == 'lumped' else self.layer_mid_z(row)
            line = [xy(q) + [z] for q in p['line']] if p.get('line') else None
            if p['kind'] == 'lumped':
                pts = [xy(q) + [z] for q in p['polygon'][0][:4]]
                sheet = app.modeler.create_polyline([_mm(q) for q in pts], cover_surface=True, close_surface=True,
                                                    name=f'{name}_sheet')
                if self.terminal:
                    ref = self.terminal_reference(app, line[0], line[1], f"Port {p['name']}")
                    port = app.lumped_port(assignment=sheet.name, reference=ref, impedance=float(p['impedance_ohm']),
                                           name=name, renormalize=bool(p['renormalize']), deembed=bool(p['deembed']))
                else:
                    port = app.lumped_port(assignment=sheet.name, integration_line=[_mm(line[0]), _mm(line[1])],
                                           impedance=float(p['impedance_ohm']), name=name,
                                           renormalize=False, deembed=bool(p['deembed']))
                if port and mesh_on:
                    app.mesh.assign_length_mesh([sheet.name], inside_selection=False,
                                                maximum_length=f"{p['mesh_um']}um", maximum_elements=None,
                                                name=f'mesh_{name}')
            else:
                self.need_box(geo, f"Wave port {p['name']}")
                cx, cy = xy(p['center'])
                nx, ny = p['normal']
                w, h = float(p['width_um']), float(p['height_um'])
                # The port stands on the box face, so the box must end at the chip edge there.
                if abs(ny) < 1e-9:
                    face = bx0 if nx > 0 else bx1
                    off = abs(cx - face)
                    axis = 'x'
                else:
                    face = by0 if ny > 0 else by1
                    off = abs(cy - face)
                    axis = 'y'
                if off > 1e-3:
                    raise BuildError(f"Wave port {p['name']} is {off:g} um inside the vacuum box: set the Model tab's "
                                     f'margin in {axis} to 0 so the box ends at the chip edge, where the port is.')
                # The port starts at its bottom z when set (z = 0 is the substrate's top, -t the bottom of a
                # substrate t um thick), else it is centered on the metal. Either way it is clipped to the box.
                z0 = p.get('z0_um')
                if z0 is not None:
                    z_lo, z_hi = max(bz0, float(z0)), min(bz1, float(z0) + h)
                else:
                    z_lo, z_hi = max(bz0, z - h / 2), min(bz1, z + h / 2)
                if z0 is not None and not z_lo - 1e-6 <= z <= z_hi + 1e-6:
                    raise BuildError(f"Wave port {p['name']} runs from z = {z_lo:g} to {z_hi:g} um, which misses its "
                                     f'metal at z = {z:g} um: lower its bottom z or make it taller.')
                if axis == 'x':  # port in a y-z plane
                    sheet = app.modeler.create_rectangle(app.PLANE.YZ, _mm([face, cy - w / 2, z_lo]),
                                                         _mm([w, z_hi - z_lo]), name=f'{name}_sheet')
                else:  # port in a z-x plane
                    sheet = app.modeler.create_rectangle(app.PLANE.ZX, _mm([cx - w / 2, face, z_lo]),
                                                         _mm([z_hi - z_lo, w]), name=f'{name}_sheet')
                # The local mesh window around the CPW is imprinted on the sheet, so only that face gets the port's
                # length mesh.
                if mesh_on and p.get('mesh_window') and p.get('mesh_local', True):
                    t = self.layer_thickness_um(row) if row and self.layer_solid(row) else 0.0
                    fz0 = max(z_lo, z - t / 2 - float(p.get('mesh_below_um') or 0))
                    fz1 = min(z_hi, z + t / 2 + float(p.get('mesh_above_um') or 0))
                    (ax, ay), (bx, by) = [xy(q) for q in p['mesh_window']]
                    lo, hi = (min(ay, by), max(ay, by)) if axis == 'x' else (min(ax, bx), max(ax, bx))
                    if hi - lo > 1e-6 and fz1 - fz0 > 1e-6:
                        if axis == 'x':
                            tool = app.modeler.create_rectangle(app.PLANE.YZ, _mm([face, lo, fz0]),
                                                                _mm([hi - lo, fz1 - fz0]), name=f'{name}_fine')
                        else:
                            tool = app.modeler.create_rectangle(app.PLANE.ZX, _mm([lo, face, fz0]),
                                                                _mm([fz1 - fz0, hi - lo]), name=f'{name}_fine')
                        app.modeler.imprint([sheet.name], [tool.name], keep_originals=False)
                        if tool.name in app.modeler.object_names:
                            app.modeler.delete([tool.name])

                        def inside(f):
                            """Whether face `f`'s center lies inside the mesh window (1 nm tolerance)."""
                            c = [v * 1000.0 for v in f.center]
                            along = c[1] if axis == 'x' else c[0]
                            return lo - 1e-3 <= along <= hi + 1e-3 and fz0 - 1e-3 <= c[2] <= fz1 + 1e-3

                        faces = [f for f in app.modeler[sheet.name].faces if inside(f)]
                        if len(app.modeler[sheet.name].faces) > 1 and faces:
                            fine_face = min(faces, key=lambda f: f.area).id
                        else:
                            self.warn(f'Wave port {name}: could not imprint its mesh window - meshing the whole port.')
                dist = float(p.get('deembed_um') or 0) if p['deembed'] else 0.0
                if self.terminal:
                    # The ground the port's face cuts is its reference; each signal conductor it cuts is a terminal.
                    ref = self.wave_reference(axis, face, f"Wave port {p['name']}")
                    port = app.wave_port(assignment=sheet.name, reference=ref, modes=1,
                                         impedance=float(p['impedance_ohm']), name=name,
                                         renormalize=bool(p['renormalize']), deembed=_mm(dist) if dist else 0)
                else:
                    port = app.wave_port(assignment=sheet.name,
                                         integration_line=[_mm(line[0]), _mm(line[1])] if line else None,
                                         modes=1, impedance=float(p['impedance_ohm']), name=name,
                                         renormalize=False, deembed=_mm(dist) if dist else 0)
                if port and p['deembed'] and not dist and not self.terminal:
                    # De-embedding on at 0 um; pyaedt only turns it on for a non-zero distance.
                    port.props['DoDeembed'] = True
                    port.props['DeembedDist'] = '0mm'
                    port.update()
                if port and mesh_on:
                    app.mesh.assign_length_mesh([fine_face] if fine_face is not None else [sheet.name],
                                                inside_selection=False,
                                                maximum_length=f"{p['mesh_um']}um", maximum_elements=None,
                                                name=f'mesh_{name}')
            if not port:
                raise BuildError(f"Could not create {p['kind']} port {p['name']}.")
            if p['renormalize'] and not self.terminal:  # a terminal port is renormalized when it is made
                self.renorm_later(port, float(p['impedance_ohm']))
            names.append(name)
            self.log(f"  {p['kind']} port {name}: {float(p['impedance_ohm']):g} ohm"
                     + (' (renormalized)' if p['renormalize'] else '')
                     + (', de-embedded' + (f" {p.get('deembed_um') or 0:g} um" if p['kind'] == 'wave' else '')
                        if p['deembed'] else '')
                     + (f", {p['width_um']:g} x {p['height_um']:g} um" if p['kind'] == 'wave' else '')
                     + (f", from z = {p['z0_um']:g} um" if p['kind'] == 'wave' and p.get('z0_um') is not None else '')
                     + (f", mesh {p['mesh_um']:g} um" if mesh_on else '')
                     + (' (CPW window only)' if p['kind'] == 'wave' and mesh_on and fine_face is not None
                        else '')
                     + (', drawn integration line' if p.get('line_user') else '')
                     + (f", reference {', '.join(ref)}" if ref else ''))
        return names

    @property
    def terminal(self) -> bool:
        """Whether the driven design being built is Driven Terminal (ports refer to conductors)."""
        return self.driven_key == 'driventerminal'

    def terminal_reference(self, app, start_um, end_um, what: str) -> list[str]:
        """The reference conductors of a terminal port whose integration line runs start -> end (um, AEDT frame).

        With "Port reference" set to line end (the default) it is the metal the line ends on: ground for a port from
        a trace end to ground, the other pad for a junction between two pads. With ``'ground'``, or when no metal is
        found at the line's end, it is the ground metal.

        Raises
        ------
        BuildError
            When there is neither metal at the end of the line nor any ground metal.
        """
        metal = {n for names in self.metal.values() for n in names}
        grounds = self.ground_objects(self.metal)
        if (self.settings.get(self.driven_key) or {}).get('port_reference', 'line_end') != 'ground':
            (x0, y0, _z0), (x1, y1, z1) = start_um, end_um
            length = math.hypot(x1 - x0, y1 - y0) or 1.0
            for push in (0.0, 0.5, 2.0):  # um past the end of the line, into the metal there
                p = [x1 + (x1 - x0) / length * push, y1 + (y1 - y0) / length * push, z1]
                hit = [n for n in app.modeler.get_bodynames_from_position(_mm(p)) if n in metal]
                if hit:
                    return hit[:1]
            if grounds:
                self.warn(f'{what}: no metal at the end of its line - the ground metal is its reference.')
        if not grounds:
            raise BuildError(f'{what}: a terminal port needs a reference conductor, and there is no metal at the end '
                             'of its line nor any ground metal.')
        return grounds

    def wave_reference(self, axis: str, face_um: float, what: str) -> list[str]:
        """The ground bodies a wave port on the box face at x (axis 'x') or y = face_um cuts."""
        k0, k1 = (0, 3) if axis == 'x' else (1, 4)
        grounds = self.ground_objects(self.metal)
        cut = [n for n in grounds
               if n in self.obj_bbox and self.obj_bbox[n][k0] - 1e-3 <= face_um <= self.obj_bbox[n][k1] + 1e-3]
        if not (cut or grounds):
            raise BuildError(f'{what}: a terminal wave port needs ground metal at the port as its reference.')
        return cut or grounds

    def terminal_impedance(self, app, port: str, z_text: str) -> None:
        """Set a complex impedance on a terminal port, as the port's impedance and its terminal's renormalizing one.

        This matches what a driven-modal junction port gets; pyaedt only writes real impedances. `z_text` is AEDT
        text such as ``'93.1+290.6j ohm'``, and AEDT needs the space before the unit.
        """
        for server, prop in ((f'BoundarySetup:{port}', 'Impedance'),
                             (f'BoundarySetup:{port}_T1', 'Terminal Renormalizing Impedance')):
            try:
                app.odesign.ChangeProperty(['NAME:AllTabs', ['NAME:HfssTab', ['NAME:PropServers', server],
                                            ['NAME:ChangedProps', [f'NAME:{prop}', 'Value:=', z_text]]]])
            except Exception as exc:  # noqa: BLE001 - AEDT's COM errors
                self.warn(f'{server.split(":")[1]}: could not set its {prop.lower()} to {z_text} ({exc}) - it stays 50 ohm.')

    def renorm_later(self, port, impedance: 'float | str') -> None:
        """Queue a port for renormalization to `impedance` in port_post_processing().

        Ports are created without renormalization and renormalized once "Include Port Post Processing Effects" is on.
        A port renormalized while it is off makes AEDT warn, once per port, and turning it on before the ports exist
        does not stick.
        """
        if port:
            self._renorm.append((port, impedance))

    def port_post_processing(self, app) -> None:
        """Turn on "Include Port Post Processing Effects" and renormalize the queued ports (renorm_later).

        The setting (Edit Sources) makes renormalized and de-embedded ports apply to the field results too. The
        excitations keep HFSS's default power: 1 W on the first, 0 W on the rest.
        """
        try:
            sources = list(app.excitation_names or [])  # 'Port1:1', ... (port:mode)
        except Exception:
            sources = []
        if not sources:
            if self._renorm:
                self.warn(f'{len(self._renorm)} port(s) were not renormalized: AEDT did not list the excitations. '
                          'Renormalize them by hand in Edit Sources.')
                self._renorm = []
            return
        ok = app.edit_sources({n: ('1W' if i == 0 else '0W', '0deg') for i, n in enumerate(sources)},
                              include_port_post_processing=True)
        if ok:
            self.log(f'  port post-processing effects on ({len(sources)} excitation(s))')
        else:
            self.warn('Could not turn on "Include Port Post Processing Effects" (Edit Sources).')
        for port, imp in self._renorm:
            # What pyaedt writes for renormalize=True: the flag and each mode's impedance.
            port.auto_update = False
            port.props['RenormalizeAllTerminals'] = True
            for mode in (port.props.get('Modes') or {}).values():
                # A number is a real impedance in ohm; a string is already AEDT text ('93+290j ohm').
                mode['RenormImp'] = imp if isinstance(imp, str) else f'{imp:g}ohm'
            port.auto_update = True
            port.update()
        if self._renorm:
            self.log(f'  {len(self._renorm)} port(s) renormalized')
        self._renorm = []

    # ------------------------------------------------------------------ designs

    def build_eigenmode(self, desktop_project) -> dict:
        """Build the HFSS eigenmode design, with junctions always as lumped RLC; solve it and run EPR when asked.

        Returns the design's result: ``design_name``, ``setup``, ``junctions`` and, after a run, ``modes`` and
        ``epr`` (see per_setup_result for several setups).
        """
        from ansys.aedt.core import Hfss

        s = self.settings['eigenmode']
        app = Hfss(project=desktop_project, design=s['design_name'], solution_type='Eigenmode')
        self.last_app = app
        app.modeler.model_units = MODEL_UNITS
        geo = self.draw_substrate_and_box(app, with_box=self.use_box)
        metal = self.import_metal(app, 'hfss')
        if s.get('box_boundary') == 'radiation':
            self.radiation_on_box(app, geo)
        self.metal_mesh(app, metal)
        self.gap_mesh(app, geo, 'hfss')
        self.stack_parts(app, geo, metal)  # a chip stack's bumps (and its gap fill carved)
        # Junctions come after the mesh cuts, because their current lines are pinned to vertices that the cuts
        # would replace (see build_driven).
        jjs = self.import_junctions(app, 'rlc', per_junction=False)  # eigenmode: always RLC
        self.mesh(app, jjs, metal, geo, s)
        setups = self.setups_of(s)
        for ss in setups:
            app.create_setup(
                ss['setup_name'],
                MinimumFrequency=f"{ss['min_freq']}GHz",
                NumModes=int(ss['n_modes']),
                MaximumPasses=int(ss['max_passes']),
                MinimumPasses=int(ss['min_passes']),
                MinimumConvergedPasses=int(ss['min_converged']),
                PercentRefinement=float(ss['percent_refinement']),
                MaxDeltaFreq=float(ss['max_delta_freq']),
                BasisOrder=int(ss['basis_order']),
                ConvergeOnRealFreq=bool(ss.get('converge_real_freq')),
            )
        self.log_setups(setups)
        app.save_project()
        result = {'design_name': app.design_name, 'setup': s['setup_name'], 'junctions': jjs}
        per = [{'setup': ss['setup_name']} for ss in setups]
        if self.run:
            if s.get('run_epr') and not jjs:
                self.warn('EPR skipped: the design has no junctions.')
            for ss, one in zip(setups, per):
                self.solve(app, ss['setup_name'])
                one['modes'] = self.eigenmodes(app, ss['setup_name'], ss['_tag'])
                if s.get('run_epr') and jjs:
                    one['epr'] = self.run_epr(app, ss, jjs)
        return self.per_setup_result(result, self.listed_setups(per))

    def build_drivenmodal(self, desktop_project) -> dict:
        """HFSS Driven Modal: S-parameters per port mode (see build_driven)."""
        return self.build_driven(desktop_project, 'drivenmodal')

    def build_driventerminal(self, desktop_project) -> dict:
        """HFSS Driven Terminal: the driven-modal model with terminal ports.

        Each port refers to a conductor (see terminal_reference), and the S-parameters are per terminal, from
        voltages and currents rather than modes.
        """
        return self.build_driven(desktop_project, 'driventerminal')

    def build_driven(self, desktop_project, key: str) -> dict:
        """Build a driven HFSS design (`key` ``'drivenmodal'`` or ``'driventerminal'``) and solve it when asked.

        Each setup gets its own sweeps. After a run the S-parameters of every sweep are exported as Touchstone
        files. Returns the design's result with ``ports``, ``junctions``, ``sweeps`` and, after a run,
        ``touchstones``; several setups are listed under ``setups``.
        """
        from ansys.aedt.core import Hfss

        self.driven_key = key
        self.__dict__.pop('_jj_freq', None)  # the junction frequency is this design's
        s = self.settings[key]
        app = Hfss(project=desktop_project, design=s['design_name'],
                   solution_type='Terminal' if key == 'driventerminal' else 'Modal')
        self.last_app = app
        app.modeler.model_units = MODEL_UNITS
        geo = self.draw_substrate_and_box(app, with_box=self.use_box)
        metal = self.import_metal(app, 'hfss')
        self.metal = metal
        jj_mode = s.get('junction_mode') or 'port'
        if s.get('box_boundary') == 'radiation':
            self.radiation_on_box(app, geo)
        self.metal_mesh(app, metal)
        self.gap_mesh(app, geo, 'hfss')
        self.stack_parts(app, geo, metal)  # a chip stack's bumps (and its gap fill carved)
        # Bounding boxes are read after the mesh cuts and imprints. A terminal wave port takes every ground body its
        # face cuts as its reference (the ground plane); a ground body left out would become a terminal of its
        # own ("terminals touch or overlap each other").
        self.obj_bbox = {n: _bbox_um(app.modeler[n]) for names in metal.values() for n in names}
        # Junctions and ports come last. AEDT pins an integration (current) line's ends to the vertices under them,
        # and cutting ground bands, gap fills or imprints afterwards replaces those vertices, so the line jumps to
        # the origin. They also come after the box boundary, because a wave port on a box face overrides it there.
        jjs = self.import_junctions(app, jj_mode)
        self.mesh(app, jjs, metal, geo, s)
        ports = self.add_ports(app, s.get('ports') or []) + self.add_design_ports(app, geo)
        if not ports and not any(o.get('mode') == 'port' for o in jjs):
            self.warn(f"Driven {'terminal' if self.terminal else 'modal'} design has no ports - it will not produce "
                      'S-parameters.')
        self.port_post_processing(app)
        # Each setup has its own sweeps, none, one or several, since a sweep belongs to its setup in AEDT.
        setups = self.setups_of(s)
        per = []
        for ss in setups:
            ports_only = bool(ss.get('ports_only')) and self.terminal
            app.create_setup(
                ss['setup_name'],
                setup_type='HFSSDriven',
                Frequency=f"{ss['solution_freq']}GHz",
                MaxDeltaS=float(ss['max_delta_s']),
                MaximumPasses=int(ss['max_passes']),
                MinimumPasses=int(ss['min_passes']),
                MinimumConvergedPasses=int(ss['min_converged']),
                PercentRefinement=float(ss['percent_refinement']),
                BasisOrder=int(ss['basis_order']),
                # Driven Terminal's "Solve ports only" is a solve type, as AEDT records it: only the 2D port
                # solutions (Zo, gamma), not the 3D model.
                SolveType='PortsOnly' if ports_only else 'Single',
            )
            if ports_only:
                self.log(f"  {ss['setup_name']}: solves the ports only (port Zo and gamma, no S-parameters, no sweeps)")
            sweeps = [] if ports_only else self.driven_sweeps(ss)  # a ports-only setup has no sweeps
            prefix = f"  {ss['setup_name']}: " if len(setups) > 1 else '  '
            if not sweeps and len(setups) > 1 and not ports_only:
                self.log(f'{prefix}no sweep (solves at {float(ss["solution_freq"]):g} GHz only)')
            for sw in sweeps:
                interp = sw['sweep_type'] == 'Interpolating'
                app.create_linear_count_sweep(
                    setup=ss['setup_name'],
                    units='GHz',
                    start_frequency=sw['start'],
                    stop_frequency=sw['stop'],
                    num_of_freq_points=sw['points'],
                    name=sw['name'],
                    save_fields=sw['save_fields'] and not interp,
                    sweep_type=sw['sweep_type'],
                    # Shared by every interpolating sweep of the setup.
                    interpolation_tol=float(ss.get('interp_tol') or INTERP_TOL_PERCENT),
                    interpolation_max_solutions=int(ss.get('interp_max_solutions') or INTERP_MAX_SOLUTIONS),
                )
                self.log(f"{prefix}sweep {sw['name']}: {sw['sweep_type']}, {sw['start']:g}-{sw['stop']:g} GHz, "
                         f"{sw['points']} points")
            per.append({'setup': ss['setup_name'], 'sweeps': [sw['name'] for sw in sweeps], '_ss': ss, '_sweeps': sweeps,
                        **({'ports_only': True} if ports_only else {})})
        app.save_project()
        result = {'design_name': app.design_name, 'setup': s['setup_name'], 'ports': ports, 'junctions': jjs}
        if self.run:
            n_ports = len(ports) + sum(1 for o in jjs if o.get('mode') == 'port')
            every = []
            for one in per:
                ss = one['_ss']
                self.solve(app, ss['setup_name'])
                if one.get('ports_only'):
                    continue  # no S-parameters to export; the port results (Zo, gamma) are in AEDT
                if n_ports:
                    files = []
                    for sw in one['_sweeps']:
                        out = Path(self.paths['results_dir']) / \
                            f"{_safe(app.design_name)}{ss['_tag']}_{_safe(sw['name'])}.s{n_ports}p"
                        app.export_touchstone(setup=ss['setup_name'], sweep=sw['name'], output_file=str(out))
                        if out.exists():
                            files.append(str(out))
                    one['touchstones'] = files
                    every += files
            if n_ports:
                result['touchstones'] = every
                result['touchstone'] = every[0] if every else None
        for one in per:
            one.pop('_ss')
            one.pop('_sweeps')
        result['sweeps'] = per[0]['sweeps']
        if per[0].get('ports_only'):
            result['ports_only'] = True
        if len(per) > 1:
            result['setups'] = per
        return result

    @staticmethod
    def driven_sweeps(s: dict) -> list[dict]:
        """The driven setup's frequency sweeps, checked.

        Settings keep a list of sweeps (a settings dict with only ``sweep_*`` fields is read as one sweep). Names must
        be unique, each start below its stop, each sweep at least 2 points, and all sweeps together at most
        MAX_SWEEP_POINTS points.

        Raises
        ------
        BuildError
            When a check fails.
        """
        rows = s.get('sweeps')
        if rows is None and s.get('sweep_start') is not None:
            rows = [{'name': 'Sweep', 'sweep_type': s.get('sweep_type'), 'start': s['sweep_start'],
                     'stop': s['sweep_stop'], 'points': s['sweep_points'], 'save_fields': s.get('save_fields')}]
        out, names = [], set()
        for i, r in enumerate(rows or []):
            name = _safe(str(r.get('name') or f'Sweep{i + 1}'))
            if name in names:
                raise BuildError(f'Two frequency sweeps are named {name}.')
            names.add(name)
            start, stop, points = float(r['start']), float(r['stop']), int(r['points'])
            if not 0 <= start < stop:
                raise BuildError(f'Sweep {name}: the start must be below the stop frequency.')
            if points < 2:
                raise BuildError(f'Sweep {name}: needs at least 2 points.')
            out.append({'name': name, 'sweep_type': r.get('sweep_type') or 'Interpolating', 'start': start,
                        'stop': stop, 'points': points, 'save_fields': bool(r.get('save_fields'))})
        total = sum(sw['points'] for sw in out)
        if total > MAX_SWEEP_POINTS:
            raise BuildError(f'The sweeps have {total} points in total - at most {MAX_SWEEP_POINTS} across all sweeps.')
        return out

    def build_q3d(self, desktop_project) -> dict:
        """Build the Q3D capacitance design (no junctions) and solve it when asked.

        Returns the design's result with ``nets``, the source voltages if any and, after a run, the capacitance
        matrix, the net charges and the per-entry convergence report.
        """
        from ansys.aedt.core import Q3d

        s = self.settings['q3d']
        app = Q3d(project=desktop_project, design=s['design_name'])
        self.last_app = app
        app.modeler.model_units = MODEL_UNITS
        geo = self.draw_substrate_and_box(app, with_box=self.use_box)
        metal = self.import_metal(app, 'q3d')
        if self.gds['junctions']:
            self.log('  junctions and drawn junction wires are left out of Q3D (capacitance model: pads and ground '
                     'only; Lj is added in the LOM analysis)')
        # An optional grounded PEC shell around the vacuum box. It is off by default, leaving the vacuum box alone,
        # referenced to infinity as Q3D does.
        wall = self.q3d_box_wall(app, geo) if s.get('box_wall') else None
        self.metal_mesh(app, metal)
        self.gap_mesh(app, geo, 'q3d')
        self.stack_parts(app, geo, metal)  # a chip stack's bumps (and its gap fill carved)
        nets = self.assign_nets(app, s, metal, extra_ground=[wall] if wall else [])
        setups = self.setups_of(s)
        for ss in setups:
            setup = app.create_setup(ss['setup_name'], AdaptiveFreq=f"{ss['adaptive_freq']}GHz",
                                     SaveFields=bool(ss.get('save_fields', True)))
            setup.props['Cap'].update(_cap_settings(ss))
            setup.update()
            _set_solves(setup, ss, (('capacitance_enabled', 'solve_cg'), ('ac_rl_enabled', 'solve_ac_rl'),
                                    ('dc_enabled', 'solve_dc_rl')))
        self.log_setups(setups)
        volts = self.source_voltages(app, s.get('source_voltages') or [], nets)
        app.save_project()
        result = {'design_name': app.design_name, 'setup': s['setup_name'], 'nets': nets}
        if volts:
            result['source_voltages'] = volts
        self.write_circuit_hints(app.design_name, nets)
        per = [{'setup': ss['setup_name']} for ss in setups]
        if self.run:
            for ss, one in zip(setups, per):
                self.solve(app, ss['setup_name'])
                if ss.get('solve_cg') and ss.get('export_matrix', True):
                    one['capacitance'] = self.cap_matrix(app, ss)
                    if volts and one['capacitance']:
                        one['charges'] = charges(one['capacitance'], volts)
                if ss.get('solve_cg'):
                    one['convergence'] = self.matrix_convergence(app, ss, [x['net'] for x in nets['signals']])
        return self.per_setup_result(result, self.listed_setups(per))

    def build_q2d(self, desktop_project) -> dict:
        """Build the Q2D Extractor design of the cross-section drawn in the viewer (``cross_section.py``).

        Substrate and vacuum are rectangles, and so is the metal the line crosses, at the layer's thickness. Each
        signal net is one conductor and the ground bodies are the reference ground. The solve gives per-unit-length
        capacitance, and inductance when asked.
        """
        from ansys.aedt.core import Q2d

        from backend.services import cross_section

        s = self.settings['q2d']
        try:
            xs = cross_section.build(self.design, self.model)
        except cross_section.CrossSectionError as exc:
            raise BuildError(str(exc)) from exc
        app = Q2d(project=desktop_project, design=s['design_name'])
        self.last_app = app
        app.modeler.model_units = 'um'  # the 2D sketch is drawn in um: x along the cut line, y the height above the chip
        self.log(f"  cross-section: {xs['length_um']:.1f} um along ({xs['line_um'][0][0]:.1f}, {xs['line_um'][0][1]:.1f}) -> "
                 f"({xs['line_um'][1][0]:.1f}, {xs['line_um'][1][1]:.1f}) um; {len(xs['nets']['signals'])} signal net(s)")
        nets = self.draw_cross_section(app, xs, s)
        setups = self.setups_of(s)
        for ss in setups:
            setup = app.create_setup(ss['setup_name'], AdaptiveFreq=f"{ss['adaptive_freq']}GHz",
                                     SaveFields=bool(ss.get('save_fields', True)))
            cap = _cap_settings(ss)
            try:
                setup.props['Cap'].update(cap)
            except KeyError:
                setup.props['Cap'] = cap
            setup.update()
            _set_solves(setup, ss, (('capacitance_enabled', 'solve_cg'), ('ac_rl_enabled', 'solve_rl')))
        self.log_setups(setups)
        app.save_project()
        result = {'design_name': app.design_name, 'setup': s['setup_name'], 'nets': nets,
                  'cross_section': {'line_um': xs['line_um'], 'length_um': xs['length_um']}}
        per = [{'setup': ss['setup_name']} for ss in setups]
        if self.run:
            for ss, one in zip(setups, per):
                self.solve(app, ss['setup_name'])
                if ss.get('solve_cg') and ss.get('export_matrix', True):
                    one['capacitance'] = self.cap_matrix(app, ss)
        return self.per_setup_result(result, self.listed_setups(per))

    def draw_cross_section(self, app, xs: dict, s: dict) -> dict:
        """The cross-section as 2D rectangles in the XY plane (um: x along the line, y the height) and its conductors.
        Returns {'ground': [object names], 'signals': [{'net', 'objects'}]}."""
        m = self.model
        margin = float(s.get('side_margin') or 0.0)
        width = xs['length_um'] + 2 * margin
        x0 = -margin
        t = float(m['substrate_thickness'])
        above, below = float(m['vacuum_above']), float(m['vacuum_below'])
        sheet_t = float(s.get('sheet_thickness') or 0.1)
        stacked = bool(xs.get('substrates'))
        if stacked:
            # A stack of chips (cross_section._build_stack): each chip's substrate over the part of the line it
            # covers, with one vacuum around them all, so the gaps between the chips are vacuum.
            subs = []
            for sub in xs['substrates']:
                mat = self.chip_material(app, sub['material'])
                for k, (a, b) in enumerate(sub['intervals'], 1):
                    name = _safe(f"substrate_{sub['label']}_{k}")
                    app.modeler.create_rectangle([a, sub['z0_um'], 0], [b - a, sub['thickness_um']], name=name, material=mat)
                    subs.append(name)
            z_lo, z_hi = xs['z_range_um']
            app.modeler.create_rectangle([x0, z_lo - below, 0], [width, z_hi - z_lo + below + above], name='vacuum_above', material='vacuum')
            app.modeler.subtract('vacuum_above', subs, keep_originals=True)
        else:
            app.modeler.create_rectangle([x0, -t, 0], [width, t], name='substrate', material=self.substrate_material(app))
            app.modeler.create_rectangle([x0, 0, 0], [width, above], name='vacuum_above', material='vacuum')
            app.modeler.create_rectangle([x0, -t - below, 0], [width, below], name='vacuum_below', material='vacuum')
        drawn: list[str] = []
        by_net: dict[str, list[str]] = {}
        for row in xs['layers']:
            height = row['thickness_um'] if not row['sheet'] else sheet_t
            mat = self.metal_material(app, row['material'])
            y = row['z0_um'] - height if row.get('down') else row['z0_um']  # a flipped chip's metal hangs from its face
            count: dict[str, int] = {}  # numbered on per net and layer (a net can cross the line in several bodies)
            for cond in row['conductors']:
                for a, b in cond['intervals']:
                    count[cond['net']] = k = count.get(cond['net'], 0) + 1
                    name = _safe(f"{cond['net']}_{row['name']}_{k}")
                    app.modeler.create_rectangle([a, y, 0], [b - a, height], name=name, material=mat)
                    drawn.append(name)
                    by_net.setdefault(cond['net'], []).append(name)
        # The metal is not part of the vacuum around it.
        if drawn:
            app.modeler.subtract('vacuum_above', drawn, keep_originals=True)
        ground = by_net.pop('ground', [])
        solve = 'SolveInside' if s.get('solve_inside') else 'SolveOnBoundary'
        signals = []
        for net, objs in by_net.items():
            app.assign_single_conductor(assignment=objs, name=net, conductor_type='SignalLine', solve_option=solve)
            signals.append({'net': net, 'objects': objs})
        if ground:
            app.assign_single_conductor(assignment=ground, name='ground', conductor_type='ReferenceGround', solve_option=solve)
        else:
            self.warn('The cross-section line crosses no ground metal: every conductor is a signal line with no '
                      'reference ground - draw the line across the ground plane as well.')
        self.log(f"  nets: ground = {len(ground)} object(s), {len(signals)} signal net(s): {', '.join(x['net'] for x in signals)}")
        return {'ground': ground, 'signals': signals}

    def build_maxwell(self, desktop_project) -> dict:
        """Build the Maxwell 3D design (magnetostatic, eddy current or transient) and solve it when asked."""
        from ansys.aedt.core import Maxwell3d

        s = self.settings['maxwell']
        app = Maxwell3d(project=desktop_project, design=s['design_name'], solution_type=s['solution_type'])
        self.last_app = app
        app.modeler.model_units = MODEL_UNITS
        geo = self.draw_substrate_and_box(app, with_box=self.use_box)
        metal = self.import_metal(app, 'maxwell')
        self.stack_parts(app, geo, metal)
        setups = self.setups_of(s)
        for ss in setups:
            if s['solution_type'] == 'Transient':
                app.create_setup(ss['setup_name'], StopTime=f"{ss['stop_time']}ns", TimeStep=f"{ss['time_step']}ps")
                continue
            kw = dict(
                MaximumPasses=int(ss['max_passes']),
                MinimumPasses=int(ss['min_passes']),
                MinimumConvergedPasses=int(ss['min_converged']),
                PercentRefinement=float(ss['percent_refinement']),
                PercentError=float(ss['percent_error']),
            )
            if s['solution_type'] == 'Magnetostatic' and ss.get('nonlinear_residual') is not None:
                kw['NonLinearResidual'] = float(ss['nonlinear_residual'])
            if s['solution_type'] == 'EddyCurrent':
                kw['Frequency'] = f"{ss['frequency']}GHz"
            app.create_setup(ss['setup_name'], **kw)
        self.log_setups(setups)
        excitations = self.excitations(app, s.get('excitations') or [], metal)
        app.save_project()
        result = {'design_name': app.design_name, 'setup': s['setup_name'], 'excitations': excitations}
        if len(setups) > 1:
            result['setups'] = [{'setup': ss['setup_name']} for ss in setups]
        if self.run:
            for ss in setups:
                self.solve(app, ss['setup_name'])
        return result

    # ------------------------------------------------------------------ helpers

    def radiation_on_box(self, app, geo: dict) -> None:
        """Put a radiation boundary on the vacuum box's outer faces only; its inner faces border the substrate."""
        self.need_box(geo, 'The radiation boundary')
        bx0, by0, bz0, bx1, by1, bz1 = geo['box_bounds']
        tol = 1e-6 * max(bx1 - bx0, by1 - by0, bz1 - bz0)
        outer = []
        for f in app.modeler[geo['vacuum_box']].faces:
            cx, cy, cz = f.center
            if (abs(cx - bx0) < tol or abs(cx - bx1) < tol or abs(cy - by0) < tol or abs(cy - by1) < tol
                    or abs(cz - bz0) < tol or abs(cz - bz1) < tol):
                outer.append(f.id)
        app.assign_radiation_boundary_to_faces(outer, name='Rad_box')

    def mesh(self, app, jjs: list[dict], metal: dict, geo: dict, s: dict) -> None:
        """Add the junction sheets' own length meshes and the design tab's metal and substrate length meshes.

        A junction sheet without a fine mesh set on the Model & GDS tab gets none, and AEDT meshes it itself.
        """
        by_len: dict[float, list[str]] = {}
        for j in jjs:
            m = j.get('mesh_um')
            if m:
                by_len.setdefault(float(m), []).append(j['sheet'])
        for k, (length, sheets) in enumerate(sorted(by_len.items())):
            # On the sheets' surface: "refine inside" means a volume, and a sheet has none, so AEDT would leave it
            # at the default size.
            app.mesh.assign_length_mesh(sheets, inside_selection=False, maximum_length=f'{length:g}um',
                                        maximum_elements=None,
                                        name='mesh_jj' if len(by_len) == 1 else f'mesh_jj_{k + 1}')
            self.log(f'  mesh: {length:g} um on {len(sheets)} junction sheet(s)')
        if s.get('mesh_metal'):
            objs = [n for names in metal.values() for n in names]
            app.mesh.assign_length_mesh(objs, inside_selection=False, maximum_length=f"{s['mesh_metal']}um", maximum_elements=None,
                                        name='mesh_metal')
        if s.get('mesh_substrate'):  # every chip's substrate in a stack
            app.mesh.assign_length_mesh(list(geo.get('substrates') or [geo['substrate']]), maximum_length=f"{s['mesh_substrate']}um",
                                        maximum_elements=None, name='mesh_substrate')

    def write_circuit_hints(self, design_name: str, nets: dict) -> None:
        """Write ``<design>_circuit.json`` next to the capacitance export, for the LOM page to prefill the circuit.

        It lists which Q3D nets each junction bridges and its Lj and Cj. Junctions are not in the Q3D model, only
        noted here.
        """
        import json

        net_of = {o: x['net'] for x in nets['signals'] for o in x.get('objects') or [x['object']]}
        net_of.update({o: 'ground' for o in nets['ground']})
        by_bbox = {tuple(b['bbox_um']): n for n, b in self.obj_body.items()}
        rows = {r['key']: r for r in self.junction_rows()}
        junctions = []
        for j in self.gds.get('junctions') or []:
            ends = [net_of.get(by_bbox.get(tuple(bb))) for bb in j.get('bodies') or []]
            ends = [e for e in ends if e]
            row = rows.get(j['key'], {})
            junctions.append({'name': _safe(j['key'].replace('/', '_')), 'key': j['key'],
                              'a': ends[0] if ends else None, 'b': ends[1] if len(ends) > 1 else 'ground',
                              'lj': row.get('lj') or '10nH', 'cj': row.get('cj') or '0fF', 'bridges': ends})
            if len(ends) != 2:
                self.warn(f"Junction {j['key']} touches {len(ends)} conductor(s) ({', '.join(ends) or 'none'}) - "
                          'check its ends in the LOM circuit.')
        out = Path(self.paths['results_dir']) / f'{_safe(design_name)}_circuit.json'
        out.write_text(json.dumps({'nets': [x['net'] for x in nets['signals']], 'junctions': junctions},
                                  indent=1), encoding='utf-8')

    def q3d_box_wall(self, app, geo: dict) -> str:
        """Wrap the vacuum box in a thin grounded PEC shell; returns the shell's name.

        Q3D has no outer boundary condition and references everything to infinity. The sample holder is a grounded
        metal box, so the shell joins the ground net. It is the Q3D counterpart of HFSS's perfect-E box.
        """
        self.need_box(geo, 'The grounded box wall')
        bx0, by0, bz0, bx1, by1, bz1 = geo['box_bounds']  # model units (mm)
        w = 0.01  # 10 um wall
        outer = app.modeler.create_box([bx0 - w, by0 - w, bz0 - w],
                                       [bx1 - bx0 + 2 * w, by1 - by0 + 2 * w, bz1 - bz0 + 2 * w],
                                       name='box_wall', material='pec')
        inner = app.modeler.create_box([bx0, by0, bz0], [bx1 - bx0, by1 - by0, bz1 - bz0], name='box_wall_cut')
        app.modeler.subtract(outer.name, [inner.name], keep_originals=False)
        # Without the purge AEDT keeps the cutting box as a history operand, shown as "box_wall_cut" under box_wall
        # (PEC) in the model tree.
        try:
            app.modeler.purge_history([outer.name])
        except Exception:
            pass
        self.log('  vacuum box wrapped in a grounded PEC wall (box_wall)')
        return outer.name

    def assign_nets(self, app, s: dict, metal: dict, extra_ground: list[str] | None = None) -> dict:
        """Assign the Q3D ground net and one signal net per remaining conductor.

        Parameters
        ----------
        app
            The pyaedt Q3D application.
        s : dict
            The Q3D tab's settings (``ground_net``, ``ground_plane_net``, ``auto_nets``).
        metal : dict
            Row name -> imported object names.
        extra_ground : list of str, optional
            More ground objects, such as the grounded box wall.

        Returns
        -------
        dict
            ``{'ground': [object names], 'signals': [{'net', 'object', 'components', 'objects'?}]}``.

        Notes
        -----
        Q3D's own auto-identify only recognizes conductor materials, not thin-conductor sheets, so the nets are
        assigned here. With ``auto_nets`` a signal net is named after the components whose metal forms the body,
        otherwise after the object.
        """
        all_objs = [n for names in metal.values() for n in names]
        ground_name = (s.get('ground_net') or '').strip()
        # Ground is an explicit object or layer name, else every body that contains ground-plane metal (the plane,
        # its islands and anything shorted to it), decided from the geometry, never by size.
        if ground_name and ground_name in metal:
            ground_objs = list(metal[ground_name])
        elif ground_name and ground_name in all_objs:
            ground_objs = [ground_name]
        else:
            if ground_name:
                self.warn(f'Ground net "{ground_name}" does not match an imported object or layer; '
                          'using the ground-plane bodies instead.')
            ground_objs = self.ground_objects(metal)
            if not ground_objs:
                self.warn('No ground-plane metal found (is "Ground plane as metal" off?) - every body is a '
                          'floating signal net, referenced to '
                          + ('the grounded box wall.' if extra_ground else 'infinity.'))
        # With the ground plane as a signal net, its bodies become a net of their own ('ground_plane'), so the
        # capacitance matrix has a row for them. Only the box wall, when there is one, is then a ground net.
        plane_signals = list(ground_objs) if s.get('ground_plane_net') == 'signal' else []
        if plane_signals:
            ground_objs = []
        ground_objs = ground_objs + list(extra_ground or [])
        # In a chip stack the bumps join conductors of two chips into one net (a group). A group with ground in it
        # is ground, every other group one signal net.
        if self.bump_touch or self.joined:
            groups = self.net_groups(all_objs)
        else:
            groups = [[n] for n in all_objs]
        joined_to_ground = []
        for group in groups:
            if any(x in ground_objs for x in group):
                joined_to_ground.extend(n for n in group if n not in ground_objs)
        ground_objs = ground_objs + joined_to_ground
        if ground_objs:
            app.assign_net(ground_objs, net_name='ground', net_type='Ground')
        elif plane_signals:
            self.log('  no ground net: every conductor, the ground plane too, is a signal net '
                     '(the matrix is referenced to infinity)')
        signals = []
        used = {'ground'}
        for group in groups:
            if any(n in ground_objs for n in group):
                continue
            n = group[0]
            comps = list(dict.fromkeys(c for x in group for c in self.body_components(x)))
            net = n
            if any(x in plane_signals for x in group):
                net = 'ground_plane'
            elif s.get('auto_nets', True) and comps:
                net = _safe('_'.join(comps))[:48]
            base, k = net, 2
            while net in used:
                net, k = f'{base}_{k}', k + 1
            used.add(net)
            app.assign_net(group, net_name=net, net_type='Signal')
            signals.append({'net': net, 'object': n, 'components': comps,
                            **({'objects': group} if len(group) > 1 else {})})
        self.log(f'  nets: ground = {ground_objs or "none"}, {len(signals)} signal net(s)'
                 + (f' (the ground plane is {[x["net"] for x in signals if x["object"] in plane_signals]})' if plane_signals else ''))
        return {'ground': ground_objs, 'signals': signals}

    def source_voltages(self, app, rows: list[dict], nets: dict) -> dict[str, float]:
        """Apply the Q3D "Source voltages" table and return ``{net: volts}`` for the nets set.

        The voltages go into AEDT's Edit Sources, which the field plots and exports use. A net that is not listed
        keeps AEDT's default, and a listed net that does not exist is warned about.
        """
        have = {x['net'] for x in nets['signals']}
        volts: dict[str, float] = {}
        for row in rows or []:
            net = (row.get('net') or '').strip()
            if not net:
                continue
            v = _volts(row.get('value'))
            if net not in have:
                self.warn(f'Source voltage: there is no signal net named {net!r} '
                          f'(nets: {", ".join(sorted(have)) or "none"}).')
            elif v is None:
                self.warn(f"Source voltage on {net}: {row.get('value')!r} is not a voltage.")
            else:
                volts[net] = v
        if volts and not app.edit_sources(cg={n: (f'{v:g}V', '0deg') for n, v in volts.items()}):
            self.warn('AEDT did not accept the source voltages.')
        elif volts:
            self.log('  source voltages: ' + ', '.join(f'{n} = {v:g} V' for n, v in volts.items()))
        return volts

    def body_components(self, obj_name: str) -> list[str]:
        """Components whose metal forms an imported body."""
        return list((self.obj_body.get(obj_name) or {}).get('components') or [])

    def excitations(self, app, rows: list[dict], metal: dict) -> list[str]:
        """Add the Maxwell voltage and current excitations; returns their names.

        A row targets an object, or a layer with exactly one object. Rows whose target is missing or ambiguous are
        skipped with a warning.
        """
        made = []
        for row in rows:
            target = (row.get('target') or '').strip()
            if target in metal:
                objs = metal[target]
                if len(objs) != 1:
                    self.warn(f"Excitation {row.get('name')}: layer {target} has {len(objs)} objects "
                              f'({", ".join(objs[:6])}...) - name one object.')
                    continue
                target = objs[0]
            if target not in app.modeler.object_names:
                self.warn(f"Excitation {row.get('name')}: no object named {target!r}.")
                continue
            name = _safe(row.get('name') or f'Exc{len(made) + 1}')
            if row.get('kind') == 'voltage':
                app.assign_voltage(target, amplitude=_q(row['value']), name=name)
            else:
                app.assign_current(target, amplitude=_q(row['value']), name=name)
            made.append(name)
        return made

    @staticmethod
    def setups_of(s: dict) -> list[dict]:
        """Every setup of a design tab, each as the values it is built with.

        The first setup is the tab's own values; each entry of ``more_setups`` is laid over them (simSchema.js: the
        fields of the tab's setup sections). Each setup carries ``'_tag'``, ``''`` for the first and
        ``'_<setup name>'`` for the others, which tells their exported files apart.

        Raises
        ------
        BuildError
            For a setup without a name or two setups with the same name.
        """
        out = [{**s, '_tag': ''}]
        for m in s.get('more_setups') or []:
            ss = {**s, **(m or {})}
            ss.pop('more_setups', None)
            out.append(ss)
        names = set()
        for i, ss in enumerate(out):
            name = str(ss.get('setup_name') or '').strip()
            if not name:
                raise BuildError(f'Setup {i + 1} has no name.')
            if name in names:
                raise BuildError(f'Two setups are named {name}.')
            names.add(name)
            if i:
                ss['_tag'] = f'_{_safe(name)}'
        return out

    def log_setups(self, setups: list[dict]) -> None:
        """Names the setups in the log when a design has more than one."""
        if len(setups) > 1:
            self.log(f"  {len(setups)} setups: {', '.join(ss['setup_name'] for ss in setups)}")

    def listed_setups(self, per: list[dict]) -> list[dict]:
        """What per_setup_result lists: every setup's results after a run, else the setup names when there are two
        or more setups, else nothing."""
        if self.run or len(per) > 1:
            return per
        return []

    @staticmethod
    def per_setup_result(result: dict, per: list[dict]) -> dict:
        """Merge the setups' results into the design's result.

        The first setup's results stay at the top level, where the LOM page, HPC and comparisons read them. With more
        than one setup every setup's results are listed under ``'setups'`` as well.
        """
        if per:
            result.update({k: v for k, v in per[0].items() if k != 'setup'})
        if len(per) > 1:
            result['setups'] = per
        return result

    def solve(self, app, setup: str) -> None:
        """Analyze one setup; raises BuildError when AEDT reports failure."""
        self.log(f'  solving {app.design_name} / {setup} ...')
        t0 = time.time()
        if not app.analyze_setup(setup):
            raise BuildError(f'Analysis of {app.design_name} / {setup} failed (see the AEDT message log).')
        self.log(f'  solved in {time.time() - t0:.0f} s')

    def eigenmodes(self, app, setup: str, tag: str = '') -> list[dict]:
        """Export a setup's eigenmodes to the results folder and return them parsed (see parse_eigenmodes)."""
        out = Path(self.paths['results_dir']) / f'{_safe(app.design_name)}{tag}_eigenmodes.txt'
        # ExportEigenmodes lives on the Solutions module, as pyEPR uses it; '' is the nominal variation.
        app.osolution.ExportEigenmodes(f'{setup} : LastAdaptive', '', str(out))
        modes = parse_eigenmodes(out.read_text(encoding='utf-8', errors='replace'))
        self.log('  modes: ' + ', '.join(f"{m['freq_ghz']:.4f} GHz" for m in modes))
        return modes

    def cap_matrix(self, app, s: dict) -> dict | None:
        """Export a setup's capacitance matrix and return it parsed with its unit and file, or None on failure."""
        unit = s.get('cap_units') or 'fF'
        out = Path(self.paths['results_dir']) / f"{_safe(app.design_name)}{s.get('_tag') or ''}_capacitance.txt"
        ok = app.export_matrix_data(str(out), problem_type='C', setup=s['setup_name'], sweep='LastAdaptive',
                                    c_unit=unit)
        if not ok or not out.exists():
            self.warn('Could not export the capacitance matrix.')
            return None
        parsed = parse_cap_matrix(out.read_text(encoding='utf-8', errors='replace'))
        return {'unit': unit, 'file': str(out), **(parsed or {})}

    def matrix_convergence(self, app, s: dict, nets: list[str]) -> dict | None:
        """Check that every capacitance matrix entry converged, not just Q3D's global criterion.

        Over the last ``min_converged`` pass-to-pass steps, each C(i, j), the diagonal included, must change by at
        most the setup's percent error (Q3D_PERCENT_ERROR when the setup names none). The values per adaptive pass
        come from AEDT's ReportSetup. The report keeps them (``'values'`` per element, ``'pass_numbers'``) for the
        Tracker's per-pass table. Returns None without signal nets or when the values cannot be read.
        """
        if not nets:
            self.log('  convergence check: no signal net - nothing to check')
            return None
        target = float(s.get('percent_error') or 0) or Q3D_PERCENT_ERROR
        window = max(1, int(s.get('min_converged') or 1))
        unit = s.get('cap_units') or 'fF'
        scale = {'fF': 1e15, 'pF': 1e12, 'nF': 1e9, 'uF': 1e6}.get(unit, 1e15)
        pairs = [(a, b) for i, a in enumerate(nets) for b in nets[i:]]
        exprs = [f'C({a},{b})' for a, b in pairs]
        try:
            rs = app.odesign.GetModule('ReportSetup')
            data = rs.GetSolutionDataPerVariation(
                'Matrix', f"{s['setup_name']} : AdaptivePass", ['Context:=', 'Original'], ['Pass:=', ['All']], exprs,
            )[0]
            passes = [int(p) for p in data.GetSweepValues('Pass')]
            series = {e: [float(v) for v in data.GetRealDataValues(e, True)] for e in exprs}  # SI (F)
        except Exception as exc:
            self.warn(f'Could not read per-pass capacitances for the convergence check: {type(exc).__name__}: {exc}')
            return None
        # A pass without a solution, such as the last one when the pass limit is hit, reads back as NaN and is left
        # out.
        keep = [k for k in range(len(passes)) if all(math.isfinite(series[e][k]) for e in exprs)]
        passes = [passes[k] for k in keep]
        series = {e: [v[k] for k in keep] for e, v in series.items()}

        n_pass = len(passes)
        elements = []
        for (a, b), e in zip(pairs, exprs):
            vals = series[e]
            steps = []
            for k in range(max(1, n_pass - window), n_pass):
                prev, cur = vals[k - 1], vals[k]
                steps.append(abs(cur - prev) / abs(cur) * 100 if cur else (0.0 if prev == cur else float('inf')))
            delta = max(steps) if steps else None
            elements.append({
                'nets': [a, b],
                'value': vals[-1] * scale if vals else None,
                'previous': vals[-2] * scale if len(vals) > 1 else None,
                'delta_percent': delta,
                'converged': delta is not None and delta <= target,
                'values': [v * scale for v in vals],
            })
        elements.sort(key=lambda el: -(el['delta_percent'] if el['delta_percent'] is not None else float('inf')))
        n_ok = sum(el['converged'] for el in elements)
        checkable = n_pass >= 2
        report = {
            'target_percent': target,
            'window': window,
            'passes': n_pass,
            'pass_numbers': passes,
            'max_passes': int(s['max_passes']),
            # AEDT may list passes it never solved (NaN), so the solved ones are counted. When the limit is hit the
            # last one can read back NaN too, hence max - 1.
            'hit_max_passes': n_pass >= int(s['max_passes']) - 1,
            'unit': unit,
            'checkable': checkable,
            'n_total': len(elements),
            'n_converged': n_ok,
            'all_converged': checkable and n_ok == len(elements),
            'elements': elements,
        }
        worst = elements[0] if elements else None
        if not checkable:
            self.warn('Convergence check needs at least two adaptive passes.')
        elif report['all_converged']:
            self.log(f'  convergence check: all {len(elements)} matrix entries within {target}% '
                     f'over the last {window} pass step(s) ({n_pass} passes)')
        else:
            self.warn(f'Q3D matrix convergence: {len(elements) - n_ok} of {len(elements)} entries changed by '
                      f'more than {target}% (worst C({worst["nets"][0]},{worst["nets"][1]}): '
                      f'{worst["delta_percent"]:.3g}%) after {n_pass} passes'
                      + (' - hit the maximum pass count' if report['hit_max_passes'] else ''))
        return report

    def run_epr(self, app, s: dict, jjs: list[dict]) -> dict | None:
        """Run pyEPR on a solved eigenmode setup and return the dressed frequencies and cross-Kerr matrix (MHz).

        Junctions without an inductor (a plain R or C) are left out, because pyEPR cannot quantize them. Returns
        None, with a warning, when the analysis fails; EPR never fails the build.
        """
        self.log('  running pyEPR ...')
        try:
            import os

            os.environ.setdefault('PYEPR_USE_PYAEDT', '1')
            import pyEPR as epr

            _patch_pyepr_ureg()

            pinfo = epr.ProjectInfo(project_path=str(Path(self.paths['aedt']).parent) + os.sep,
                                    project_name=Path(self.paths['aedt']).stem, design_name=app.design_name,
                                    setup_name=s['setup_name'])
            for j in jjs:
                if not j.get('lj_var'):  # no inductor (a plain R or C): not a junction pyEPR can quantize
                    continue
                pinfo.junctions[j['sheet']] = {
                    'Lj_variable': j['lj_var'], 'Cj_variable': j['cj_var'], 'rect': j['sheet'], 'line': j['line'],
                }
            pinfo.validate_junction_info()
            eprd = epr.DistributedAnalysis(pinfo)
            eprd.do_EPR_analysis()
            epra = epr.QuantumAnalysis(eprd.data_filename)
            epra.analyze_all_variations(cos_trunc=int(s['cos_trunc']), fock_trunc=int(s['fock_trunc']))
            variation = list(epra.results.keys())[0]
            res = epra.results[variation]
            chi = res['chi_ND']
            freqs = res['f_ND']
            return {
                'variation': variation,
                'junctions': [j['sheet'] for j in jjs],
                # pyEPR returns complex dtypes (imaginary parts are 0 here).
                'f_nd_mhz': [float(complex(v).real) for v in freqs],
                'chi_nd_mhz': [[float(complex(v).real) for v in row] for row in chi.values],
                'data_file': str(eprd.data_filename),
            }
        except Exception as exc:  # EPR is a bonus; never fail the build over it
            self.warn(f'pyEPR analysis failed: {type(exc).__name__}: {exc}')
            return None


def _patch_pyepr_ureg() -> None:
    """Make pyEPR's ``ureg(variation)`` return an int for a digit string.

    pyEPR indexes its variation list with ``ureg(variation)``. With current pint that returns a dimensionless
    Quantity instead of an int and raises TypeError. The module's registry is wrapped so digit strings come back as
    ints, while everything else still goes to pint. The patch is idempotent and affects this process only.
    """
    import pyEPR.core_distributed_analysis as cda

    real = cda.ureg
    if getattr(real, '_ansys_sim_shim', False):
        return

    class _UregShim:
        """pint's registry with integer passthrough for digit strings."""

        _ansys_sim_shim = True

        def __call__(self, value, *args, **kwargs):
            if isinstance(value, int) or (isinstance(value, str) and value.strip().isdigit()):
                return int(value)
            return real(value, *args, **kwargs)

        def __getattr__(self, name):
            return getattr(real, name)

    cda.ureg = _UregShim()


# ---------------------------------------------------------------------- parsing

_NUM = r'[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?'


def parse_eigenmodes(text: str) -> list[dict]:
    """Parse an HFSS ExportEigenmodes file into ``[{'mode', 'freq_ghz', 'q'?}]``.

    Rows are ``mode  Re(f)``, with an imaginary part for lossy models (``+ 1.2e3 i``, ``1.2e3i`` or a plain third
    number). Q = Re(f) / (2 Im(f)). Frequencies may be in Hz or GHz; values above 1e6 are taken as Hz.
    """
    modes = []
    for line in text.splitlines():
        if not re.match(r'^\s*\d+\s', line):
            continue
        nums = [float(n) for n in re.findall(_NUM, line.replace('i', ' ').replace('j', ' '))]
        if len(nums) < 2:
            continue
        idx, f_re = int(nums[0]), nums[1]
        f_im = abs(nums[2]) if len(nums) >= 3 else 0.0
        mode = {'mode': idx, 'freq_ghz': f_re / 1e9 if f_re > 1e6 else f_re}
        if f_im > 0:
            mode['q'] = f_re / (2 * f_im)
        modes.append(mode)
    return modes


def parse_cap_matrix(text: str) -> dict | None:
    """Parse the 'Capacitance Matrix' block of a Q3D matrix export into ``{'nets', 'matrix'}``, or None."""
    lines = text.splitlines()
    start = next((i for i, ln in enumerate(lines) if ln.strip().lower().startswith('capacitance matrix')), None)
    if start is None:
        return None
    header = None
    rows = []
    for ln in lines[start + 1:]:
        if not ln.strip():
            if rows:
                break
            continue
        parts = ln.split()
        if header is None:
            header = parts
            continue
        if len(parts) != len(header) + 1:
            break
        try:
            rows.append([float(v) for v in parts[1:]])
        except ValueError:
            break
    if not rows:
        return None
    return {'nets': header, 'matrix': rows}


# ---------------------------------------------------------------------- entry

def _drop_results(aedt: Path, designs: list[str], log) -> None:
    """Delete the saved results of the designs this build replaces, before the project opens.

    Their results go anyway. Left on disk from an aborted solve, they make graphical AEDT stop on a modal
    "Inconsistently versioned solution data ... Recover?" dialog while opening, and every call from here gets no
    answer until someone clicks it.
    """
    import shutil

    res = aedt.with_name(aedt.stem + '.aedtresults')
    for name in designs:
        for path in (res / f'{name}.results', res / f'{name}.asol'):
            if not path.exists():
                continue
            try:
                if path.is_dir():
                    shutil.rmtree(path)
                else:
                    path.unlink()
                log(f'Removed old results {path.name} (the design is rebuilt)')
            except OSError as exc:
                log(f'(could not remove {path.name}: {exc})')


def _wait_for_aedt(desktop, log, timeout_s: float = 900.0) -> None:
    """Wait until AEDT answers again, that is until GetProjectList returns a list.

    AEDT stops answering while it is busy, for example clearing a deleted design's results, or while a dialog is
    open in it. Raises BuildError after `timeout_s` seconds.
    """
    t0 = time.time()
    said = hint = False
    while True:
        try:
            if desktop.odesktop.GetProjectList() is not None:
                if said:
                    log(f'AEDT responding again after {time.time() - t0:.0f} s')
                return
        except Exception:
            pass
        waited = time.time() - t0
        if waited > timeout_s:
            raise BuildError(f'AEDT did not respond for {timeout_s:.0f} s - check the AEDT window for an open dialog.')
        if not said:
            log('Waiting for AEDT to respond ...')
            said = True
        if waited > 30 and not hint:
            log('AEDT is still not responding - if a dialog is open in the AEDT window, answer it; the build then '
                'continues.')
            hint = True
        time.sleep(5)


def _mesh_rule_line(r: dict) -> str:
    """The build log's line for a fine-mesh rule (``design['mesh_rules']``).

    It gives the rule's metal mesh (a gap rule's in the gap, a cut rule's per region, a subdivided rule's per width
    class) and its ground band, either one strip or a gradient.
    """
    if r.get('kind') == 'gap':
        return f"  fine mesh {r['name']} ({r['label']}): {r['length_um']:g} um in the gap"
    regions = r.get('pieces_preview') or []
    if r.get('cuts') and regions:
        metal = f"{len(regions)} regions at " + ', '.join(f"{p['mesh_um']:g}" for p in regions) + ' um'
    elif r.get('subdivide') and r.get('pieces'):
        metal = ', '.join(f"{p['length_um']:g} um" + (f" (>= {p['min_width_um']:g} um wide)" if p['min_width_um']
                                                      else ' (narrowest)') for p in r['pieces'])
    else:
        metal = f"{r['length_um']:g} um"
    line = f"  fine mesh {r['name']} ({r['label']}): {metal}"
    if not r['band']:
        return line
    steps = mesh_rules.band_steps_of(r)
    if len(steps) == 1:
        return line + f", ground band {r['band_um']:g} um wide at {mesh_rules.band_mesh_um(r):g} um"
    return (line + f", ground gradient band {r['band_um']:g} um wide in {len(steps)} divisions: "
            + ', '.join(f"{st['width_um']:g} um at {st['mesh_um']:g} um" for st in steps))


def build(job: dict, log) -> dict:
    """Write the GDS for a job and, unless it only asks for GDS, build (and optionally solve) its AEDT designs.

    Parameters
    ----------
    job : dict
        The sim worker's job (see Builder). ``action == 'gds'`` stops after writing the GDS files.
    log : callable
        Takes one log line.

    Returns
    -------
    dict
        For a GDS-only job ``{gds, warnings, elapsed_s}``. Otherwise ``{project, gds, designs, warnings, elapsed_s,
        ok}``, where ``designs`` holds each enabled design's result and ``ok`` is whether all of them succeeded.

    Raises
    ------
    BuildError
        When no design is enabled, the project is locked by another AEDT session, or AEDT stops responding.
    """
    b = Builder(job, log)
    t0 = time.time()
    model = b.model
    enabled = [k for k in DESIGN_KEYS if b.settings.get(k, {}).get('enabled')]
    only_gds = job.get('action') == 'gds'

    Path(b.paths['results_dir']).mkdir(parents=True, exist_ok=True)
    log(f"Writing GDS -> {b.paths['gds']}")
    # Q3D models the design's own metal only, so drawn junction wires (leads) and junctions stay out of the
    # capacitance model.
    q3d_only = bool(enabled) and set(enabled) <= {'q3d', 'q2d'}
    if 'q3d' in enabled and not q3d_only:
        b.warn('Q3D is built together with other designs: the drawn junction wires are included for all of them.')
    b.gds = write_gds(b.design, model, b.paths['gds'], jj_wires=not q3d_only)
    b.bands = b.gds.pop('mesh_bands', None) or {}  # shapely polygons: kept out of the JSON result
    b.regions = b.gds.pop('mesh_regions', None) or {}
    b.gaps = b.gds.pop('mesh_gaps', None) or {}
    log(f"  layers {b.gds['layers']}, {len(b.gds['junctions'])} junction(s)")
    for r in b.design.get('mesh_rules') or []:
        log(_mesh_rule_line(r))
    used = [int(k) for k in b.gds['layers']] + [b.gds.get('junction_layer') or 0]
    if b.bands:
        b.paths['band_gds'] = str(Path(b.paths['results_dir']) / 'ground_mesh_bands.gds')
        b.band_layers = write_band_gds(b.bands, b.paths['band_gds'], max(used) + 1)
    if b.regions:
        # Slightly larger than the selection, so the imprint never shares an edge with the body's own outline.
        grown = {layer: [{**e, 'polygon': e.get('tool') or e['polygon'].buffer(0.05, join_style='mitre')}
                         for e in items]
                 for layer, items in b.regions.items()}
        b.paths['region_gds'] = str(Path(b.paths['results_dir']) / 'metal_mesh_regions.gds')
        b.region_layers = write_band_gds(grown, b.paths['region_gds'], max(used) + 1)
    if b.gaps:
        b.paths['gap_gds'] = str(Path(b.paths['results_dir']) / 'gap_mesh_regions.gds')
        b.gap_layers = write_band_gds(b.gaps, b.paths['gap_gds'], max(used) + 1)
    if only_gds:
        return {'gds': b.gds, 'warnings': b.warnings, 'elapsed_s': round(time.time() - t0, 1)}
    # The substrate's and the 3D-solid layers' thicknesses are the user's, so the build is refused while one is blank.
    try:
        sim_thickness.require(model, b.design)
    except sim_thickness.MissingThickness as exc:
        raise BuildError(str(exc)) from exc
    if not enabled:
        raise BuildError('No Ansys design is enabled in the settings: choose a simulation to build.')

    aedt = Path(b.paths['aedt'])
    if Path(str(aedt) + '.lock').exists():
        raise BuildError(
            f'{aedt.name} is locked ({aedt.name}.lock exists): it is open in another AEDT session - close it there. '
            'If no AEDT has it open (e.g. AEDT crashed), delete the .lock file next to the project and retry.'
        )

    from ansys.aedt.core import Desktop
    from ansys.aedt.core.generic.settings import settings as aedt_settings

    # Let pyaedt errors surface as exceptions instead of `False` returns.
    aedt_settings.enable_error_handler = False
    non_graphical = bool(model.get('non_graphical'))
    log(f"Starting AEDT {model.get('aedt_version') or '(latest)'} {'non-graphical' if non_graphical else 'graphical'} ...")
    desktop = Desktop(version=model.get('aedt_version') or None, non_graphical=non_graphical, new_desktop=True,
                      close_on_exit=non_graphical)
    log(f'AEDT {desktop.aedt_version_id} ready')
    results: dict = {}
    try:
        oproject = None
        if aedt.exists():
            _drop_results(aedt, [b.settings[k]['design_name'] for k in enabled], log)
            oproject = desktop.odesktop.OpenProject(str(aedt))
            _wait_for_aedt(desktop, log)
            project = oproject.GetName()
        else:
            aedt.parent.mkdir(parents=True, exist_ok=True)
            project = str(aedt)

        builders = {'maxwell': b.build_maxwell, 'q3d': b.build_q3d, 'q2d': b.build_q2d, 'eigenmode': b.build_eigenmode,
                    'drivenmodal': b.build_drivenmodal, 'driventerminal': b.build_driventerminal}
        for key in enabled:
            name = b.settings[key]['design_name']
            # Only the designs this build owns are recreated, one at a time, saving after the delete. Without the
            # save pyaedt cannot create a design over a just-deleted one of the same name.
            if oproject is not None and name in list(oproject.GetTopDesignList()):
                log(f'Replacing existing design {name}')
                oproject.DeleteDesign(name)
                oproject.Save()
                # Deleting a design with large results keeps AEDT busy for a while. Its calls return nothing until
                # then, and pyaedt would fail to open the next design.
                _wait_for_aedt(desktop, log)
            log(f'Building {name} ({key})')
            try:
                results[key] = {'ok': True, **builders[key](project)}
            except Exception as exc:
                log(f'ERROR in {name}: {type(exc).__name__}: {exc}')
                results[key] = {'ok': False, 'design_name': name, 'error': f'{type(exc).__name__}: {exc}'}
            if oproject is None and b.last_app is not None:
                oproject = b.last_app.oproject
                project = oproject.GetName()
        if oproject is not None:
            oproject.Save()
            log(f'Project saved: {aedt}')
    finally:
        try:
            if non_graphical:
                desktop.release_desktop(close_projects=True, close_on_exit=True)
            else:
                # Leave AEDT open on the built project for inspection.
                desktop.release_desktop(close_projects=False, close_on_exit=False)
        except Exception as exc:  # never mask the build result over cleanup
            log(f'(AEDT release: {type(exc).__name__}: {exc})')

    return {
        'project': str(aedt),
        'gds': b.gds,
        'designs': results,
        'warnings': b.warnings,
        'elapsed_s': round(time.time() - t0, 1),
        'ok': all(r.get('ok') for r in results.values()),
    }
