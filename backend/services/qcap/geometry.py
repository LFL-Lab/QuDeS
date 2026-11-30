"""The conductors of a built Design-tab layout around a selection, as zero-thickness sheets, for QCap.

This module does plain polygon and net bookkeeping and no solving. QCap (``solve.py``) writes these conductors as its
GDS.

The input is the ``design`` of a build result (``manager.build``): shapes and ground polygons in each chip's own frame
(mm), and for a stack each chip's offset, mirroring, face height and material. The metal of a chip is its ground plane
plus every shape that is not a cut-out, a helper or a junction, on the layers that carry metal. Touching metal is one
conductor. Junctions are left out, so the two pads of a qubit are two conductors, as in Q3D. Each junction inside the
window is reported with the two nets it bridges, and the Lj its component gives, for a lumped-oscillator analysis (the
LOM under the QCap result). Every chip's ground plane is one net, ``'ground'``, because the bumps join them.

Only metal near the selection is kept: a window around the conductors of the selected components, ``margin_um`` wider
on every side, and everything is clipped to it. Conductors that are neither selected nor ground stay in as conductors
of their own, held at 0 V while another is driven as Q3D does, so their screening is in the numbers.

Coordinates come out in µm in the shared frame of the stack. A flipped chip's frame is mirrored: x = dx - x_chip. A
selection on a flip-chip pair gives a two-face Problem; QCap knows one face and refuses it (``layout.problem_to_gds``).
"""
from __future__ import annotations

from dataclasses import dataclass, field

from shapely import affinity
from shapely.geometry import MultiPolygon, Polygon, box
from shapely.geometry.base import BaseGeometry
from shapely.ops import unary_union

from backend.services.stack_sim import SUBSTRATE_DEFAULTS

UNIT_UM = {'mm': 1000.0, 'um': 1.0, 'nm': 1e-3, 'cm': 1e4, 'm': 1e6}
GROUND = 'ground'
SNAP_UM = 1e-4  # metal closer than this is touching
_JUNCTION_REACH_UM = 1e-3  # how far a junction's sheet reaches to find the conductors it touches
_UM_PER_MM = 1000.0
_DEFAULT_SUBSTRATE = (11.45, 0.0)  # silicon's (eps_r, loss tangent), for a material the table does not know


class GeometryError(ValueError):
    """A selection whose conductors cannot be set up, with the reason."""


@dataclass(frozen=True)
class Stack:
    """The dielectrics around the metal faces.

    That is the substrate under face 0 and, for a flip-chip pair, the substrate above face 1 and the gap between the
    faces.
    """
    eps_lo: float  # substrate under face 0 (the lower chip's)
    eps_hi: float = 1.0  # substrate above face 1 (the flipped chip's); 1: no upper chip
    gap_um: float = 0.0  # face 0 to face 1

    @property
    def faces(self) -> int:
        """Return the number of metal faces: 2 for a flip-chip pair, else 1."""
        return 2 if self.gap_um > 0 else 1


@dataclass
class Conductor:
    """One net's metal on one face."""

    name: str
    face: int  # 0: the lower chip's face (or the only chip); 1: the flipped chip's face above it
    geom: BaseGeometry  # µm, shared frame, clipped to the window
    components: list[str] = field(default_factory=list)
    selected: bool = False

    @property
    def ground(self) -> bool:
        """Return whether this is the ground net."""
        return self.name == GROUND

    def polygons(self) -> list[Polygon]:
        """Return the conductor's non-empty polygons."""
        geom = self.geom
        parts = geom.geoms if isinstance(geom, MultiPolygon) else [geom]
        return [polygon for polygon in parts if not polygon.is_empty]


@dataclass
class Junction:
    """A junction in the window and the nets it bridges."""

    name: str  # '<component>/<element>'
    component: str | None
    nets: list[str]  # the nets its sheet touches: two for a junction between pads, one for a pad to ground ('ground')
    lj_nh: float | None  # from the component's options (q3d / hfss inductance), None when it gives none


@dataclass
class Problem:
    """The conductors, junctions and dielectric stack QCap is given."""

    stack: Stack
    conductors: list[Conductor]  # the nets: ground first if there is any, then the selected ones, then the others
    window: tuple[float, float, float, float]  # µm
    notes: list[str] = field(default_factory=list)
    junctions: list[Junction] = field(default_factory=list)
    face_chips: dict[int, str] = field(default_factory=dict)  # face -> the chip it is

    @property
    def nets(self) -> list[str]:
        """Return the net names, one per conductor name. The ground can be on both faces."""
        names: list[str] = []
        for conductor in self.conductors:
            if conductor.name not in names:
                names.append(conductor.name)
        return names


def permittivity(material: str | None, override: float | None = None) -> float:
    """Return the relative permittivity of a substrate `material`, or `override` when it is given."""
    if override:
        return float(override)
    return SUBSTRATE_DEFAULTS.get(str(material or 'silicon').lower(), _DEFAULT_SUBSTRATE)[0]


def _chip_transform(chip: dict, k: float):
    """Return a function that takes a shape from the chip's frame (design units) to the shared frame (µm).

    `k` is µm per design unit.
    """
    dx, dy = (chip.get('offset') or [0.0, 0.0])[:2]
    flipped = bool(chip.get('flipped'))

    def tf(g: BaseGeometry) -> BaseGeometry:
        if flipped:
            g = affinity.scale(g, xfact=-1.0, yfact=1.0, origin=(0, 0))
        return affinity.scale(affinity.translate(g, dx, dy), xfact=k, yfact=k, origin=(0, 0))

    return tf


def _polys(polygons) -> BaseGeometry:
    """Return the union of build polygons, each ``[hull, hole, ...]``. Invalid ones are repaired with buffer(0)."""
    shapes = []
    for rings in polygons or []:
        if rings and len(rings[0]) >= 3:
            polygon = Polygon(rings[0], [hole for hole in rings[1:] if len(hole) >= 3])
            shapes.append(polygon if polygon.is_valid else polygon.buffer(0))
    return unary_union(shapes) if shapes else Polygon()


def _parts(g: BaseGeometry) -> list[Polygon]:
    """Return the non-empty polygons of a geometry."""
    if g.is_empty:
        return []
    if isinstance(g, Polygon):
        return [g]
    return [part for part in getattr(g, 'geoms', []) if isinstance(part, Polygon) and not part.is_empty]


_LJ_KEYS = ('q3d_inductance', 'hfss_inductance', 'aedt_q3d_inductance', 'aedt_hfss_inductance', 'Lj', 'lj')
_PREFIX_NH = {'': 1e9, 'm': 1e6, 'u': 1e3, 'µ': 1e3, 'n': 1.0, 'p': 1e-3, 'f': 1e-6}  # nH per unit with this prefix
_HENRY_LIMIT = 1e-3  # a bare number below this is in henries; above it, already in nH


def _lj_nh(options: dict) -> float | None:
    """Return a component's junction inductance in nH from its options, or None when it gives none.

    Values such as '10nH', '10 nH' or 1e-08 (henries) are understood. A bare number, as a string or not, is read
    alike: below ``_HENRY_LIMIT`` it is henries, above it nH.
    """
    import re

    for key in _LJ_KEYS:
        value = options.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            if value < _HENRY_LIMIT:
                return float(value) * 1e9
            return float(value)
        match = re.fullmatch(r'\s*([0-9.eE+-]+)\s*([mupnfµ]?)(H?)\s*', str(value or ''))
        if match:
            try:
                number = float(match.group(1))
            except ValueError:
                continue
            if match.group(2) or match.group(3):
                inductance_nh = number * _PREFIX_NH[match.group(2)]
            else:
                inductance_nh = number * 1e9 if number < _HENRY_LIMIT else number
            if inductance_nh > 0:
                return inductance_nh
    return None


def _z_face(chip: dict) -> float:
    """Return the height of a chip's metal face (mm)."""
    return float(chip.get('z_face', 0))


def _faces(chips: list[dict], used: set[str]) -> tuple[dict[str, int], Stack, list[str]]:
    """Return which face each used chip is (0 lower, 1 the flipped chip above it), the dielectric stack, and notes."""
    notes = []
    if len(chips) <= 1:
        chip = chips[0] if chips else {}
        return ({chip.get('name', 'main'): 0}, Stack(permittivity(chip.get('material'))), notes)
    by_name = {chip['name']: chip for chip in chips}
    used_chips = [by_name[name] for name in used if name in by_name]
    face_up = [chip for chip in used_chips if not chip.get('flipped')]
    face_down = [chip for chip in used_chips if chip.get('flipped')]
    if len(face_up) > 1 or len(face_down) > 1:
        raise GeometryError('The selection spans more than two chip faces; select structures on one chip, '
                            'or on a chip and the chip flipped onto it')
    lower = face_up[0] if face_up else None
    upper = face_down[0] if face_down else None
    # The dielectrics are there even where a face has no metal in the window: the chip right below a flipped chip,
    # or the flipped chip right above a face-up one.
    if lower is None:
        below = [chip for chip in chips if not chip.get('flipped') and _z_face(chip) <= _z_face(upper)]
        lower = max(below, key=_z_face) if below else None
    if upper is None and lower is not None:
        above = [chip for chip in chips if chip.get('flipped') and _z_face(chip) >= _z_face(lower)]
        upper = min(above, key=_z_face) if above else None
    if lower is None:  # a flipped chip with nothing under it: one face, the substrate on its far side
        return ({upper['name']: 0}, Stack(permittivity(upper.get('material'))), notes)
    if upper is None:
        return ({lower['name']: 0}, Stack(permittivity(lower.get('material'))), notes)
    gap_mm = _z_face(upper) - _z_face(lower)
    if gap_mm <= 0:
        raise GeometryError(f'The flipped chip {upper["name"]} does not sit above {lower["name"]}')
    stack = Stack(permittivity(lower.get('material')), permittivity(upper.get('material')), gap_mm * _UM_PER_MM)
    return ({lower['name']: 0, upper['name']: 1}, stack, notes)


def merge_bodies(items: list[tuple[BaseGeometry, str | None]], ground: BaseGeometry | None) -> list[dict]:
    """Return the bodies of touching metal of one chip's (geometry, component) pieces.

    Pieces closer than SNAP_UM are touching. This is the one definition of a conductor, for the QCap conductors and the
    connectivity check alike.

    Returns
    -------
    list of dict
        ``{geom, components, ground}``: the body, the components with metal in it, and whether it overlaps the ground
        plane `ground`.
    """
    items = [(g, component) for g, component in items if not g.is_empty]
    if not items:
        return []
    merged = unary_union([g.buffer(SNAP_UM / 2, join_style='mitre') for g, _ in items])
    merged = merged.buffer(-SNAP_UM / 2, join_style='mitre')
    from shapely import STRtree

    # A whole chip has thousands of pieces, so only those near a body are tested.
    tree = STRtree([g for g, _ in items])
    bodies = []
    for part in _parts(merged):
        components = sorted({items[j][1] for j in tree.query(part, predicate='intersects') if items[j][1]})
        is_ground = ground is not None and part.intersects(ground) and part.intersection(ground).area > 0
        bodies.append({'geom': part, 'components': components, 'ground': is_ground})
    return bodies


def _chip_metal(design: dict, chips: list[dict], chip_names: list[str], k: float):
    """Return each chip's metal pieces, its ground plane and the junction sheets, all in the shared frame.

    Returns
    -------
    pieces : dict
        Chip name -> list of (geometry, component), the ground plane's pieces having component None.
    ground_geo : dict
        Chip name -> its ground plane.
    jj_shapes : list
        (chip name, geometry, shape) of every junction sheet that is not a helper.
    """
    grounds = design.get('ground') or []
    metal_layers = {int(g['layer']) for g in grounds} or {1}
    pieces: dict[str, list[tuple[BaseGeometry, str | None]]] = {name: [] for name in chip_names}
    ground_geo: dict[str, BaseGeometry] = {}
    transforms = {chip.get('name', 'main'): _chip_transform(chip, k) for chip in chips}
    for ground in grounds:
        chip_id = ground.get('chip') or chip_names[0]
        if int(ground['layer']) in metal_layers and chip_id in transforms:
            geo = transforms[chip_id](_polys(ground['polygons']))
            ground_geo[chip_id] = unary_union([ground_geo.get(chip_id, Polygon()), geo])
            pieces[chip_id].append((geo, None))

    jj_shapes: list[tuple[str, BaseGeometry, dict]] = []
    for shape in design.get('shapes') or []:
        chip_id = shape.get('chip') or chip_names[0]
        is_junction = shape.get('kind') == 'junction'
        if is_junction and not shape.get('helper') and shape.get('polygons') and chip_id in transforms:
            jj_shapes.append((chip_id, transforms[chip_id](_polys(shape['polygons'])), shape))
        if shape.get('subtract') or shape.get('helper') or is_junction or not shape.get('polygons'):
            continue
        if int(shape.get('layer', 1)) not in metal_layers:
            continue
        if chip_id not in transforms:
            continue
        pieces[chip_id].append((transforms[chip_id](_polys(shape['polygons'])), shape.get('component')))
    return pieces, ground_geo, jj_shapes


def _bodies(pieces: dict, ground_geo: dict, selected: set[str]) -> list[dict]:
    """Return the bodies of touching metal on every chip, with the components on each and whether they are ground."""
    bodies: list[dict] = []
    for chip_id, items in pieces.items():
        for body in merge_bodies(items, ground_geo.get(chip_id)):
            hit = bool(selected & set(body['components']))
            bodies.append({'chip': chip_id, **body, 'selected': hit and not body['ground']})
    return bodies


def _conductors(bodies: list[dict], face_of: dict[str, int], window_box) -> list[Conductor]:
    """Return the bodies on the used faces, clipped to the window and named, sorted ground, selected, then others.

    A body that is not ground is named after its components; repeats get ``#2``, ``#3`` and so on.
    """
    conductors: list[Conductor] = []
    name_counts: dict[str, int] = {}
    for body in bodies:
        if body['chip'] not in face_of:
            continue
        clipped = body['geom'].intersection(window_box)
        if clipped.is_empty or clipped.area <= 0:
            continue
        clipped = unary_union(_parts(clipped))
        if body['ground']:
            # A face-up chip's metal pieces that are separate bodies but carry ground are one net: they share the name.
            name = GROUND
        else:
            base = '+'.join(body['components']) or 'metal'
            name_counts[base] = name_counts.get(base, 0) + 1
            name = base if name_counts[base] == 1 else f'{base}#{name_counts[base]}'
        conductors.append(Conductor(name, face_of[body['chip']], clipped, body['components'], body['selected']))
    conductors.sort(key=lambda c: (not c.ground, not c.selected, c.name))
    return conductors


def _junctions(design: dict, jj_shapes: list, conductors: list[Conductor], face_of: dict[str, int],
               window_box) -> list[Junction]:
    """Return the junctions in the window with the nets each touches; one that touches none is left out."""
    options = {component.get('name'): component.get('options') or {} for component in design.get('components') or []}
    junctions: list[Junction] = []
    for chip_id, geo, shape in jj_shapes:
        if chip_id not in face_of or not geo.intersects(window_box):
            continue
        reach = geo.buffer(max(SNAP_UM, _JUNCTION_REACH_UM))
        touched = [c.name for c in conductors if face_of[chip_id] == c.face and c.geom.intersects(reach)]
        nets = sorted(dict.fromkeys(touched), key=lambda net: net == GROUND)  # a pad to ground: the pad first
        if not nets:
            continue
        component = shape.get('component')
        name = f"{component or 'junction'}/{shape.get('element') or shape.get('id')}"
        junctions.append(Junction(name, component, nets, _lj_nh(options.get(component) or {})))
    return junctions


def problem(design: dict, selected: list[str], margin_um: float = 200.0, eps_override: dict | None = None) -> Problem:
    """Return the conductors around the selected components.

    Parameters
    ----------
    design : dict
        The ``design`` of a build result.
    selected : list of str
        The selected instance ids.
    margin_um : float
        How far the window reaches past the selected conductors on every side (µm).
    eps_override : dict, optional
        ``{'lo', 'hi'}`` relative permittivities that replace the substrates' (``hi`` only for two faces).

    Raises
    ------
    GeometryError
        When the selection has no metal, is all ground, or spans more than two facing chip faces.
    """
    k = UNIT_UM.get(str(design.get('units') or 'mm'), 1000.0)
    chips = design.get('chips') or [{'name': 'main'}]
    chip_names = [chip.get('name', 'main') for chip in chips]
    selection = set(selected)
    notes: list[str] = []

    pieces, ground_geo, jj_shapes = _chip_metal(design, chips, chip_names, k)
    bodies = _bodies(pieces, ground_geo, selection)

    picked = [body for body in bodies if body['selected']]
    if not picked:
        grounded = [body for body in bodies if body['ground'] and selection & set(body['components'])]
        if grounded:
            raise GeometryError('The selected components are all connected to ground: nothing to measure')
        raise GeometryError('The selection has no metal (build the design first, and select components with metal)')
    x0, y0, x1, y1 = unary_union([body['geom'] for body in picked]).bounds
    window = (x0 - margin_um, y0 - margin_um, x1 + margin_um, y1 + margin_um)
    window_box = box(*window)

    used = {body['chip'] for body in bodies if body['geom'].intersects(window_box)}
    face_of, stack, more = _faces(chips, used)
    notes += more
    if eps_override:
        eps_hi = float(eps_override.get('hi') or stack.eps_hi) if stack.faces == 2 else 1.0
        stack = Stack(float(eps_override.get('lo') or stack.eps_lo), eps_hi, stack.gap_um)

    conductors = _conductors(bodies, face_of, window_box)
    if any(body['chip'] not in face_of and body['geom'].intersects(window_box) for body in bodies):
        notes.append('Metal of a chip that is not one of the two facing faces was left out')
    junctions = _junctions(design, jj_shapes, conductors, face_of, window_box)
    return Problem(stack, conductors, window, notes, junctions, {face: name for name, face in face_of.items()})
