"""User-chosen fine-mesh rules for metal bodies, gaps and port objects.

A metal rule names the metal it applies to by shape (component and element). In the Ansys model it applies to every
body that contains one of those shapes. The design stores the rules as::

    mesh_rules: [{id, name, shapes: [[component, element], ...], length_um, length_edited, band, band_um,
                  band_mesh_um, band_mesh_edited, subdivide, pieces: [{min_width_um, length_um, length_edited}],
                  cuts: [[[x, y], ...]], overrides: [{at: [x, y], length_um}]}]

Metal without a rule gets no length mesh, only AEDT's adaptive refinement. The fields are described below.

Length
------
``length_um`` is the surface length mesh on the rule's bodies. It is proposed from the geometry as the narrowest metal
width / 2 (``mesh_features.py``, widths only, not gaps) and shown locked until the user edits it.

Ground band
-----------
``band`` and ``band_steps`` refine the ground plane along the edge of the gap that holds the bodies, such as the
qubit's cutout. The band is one or more concentric strips, a gradient from fine next to the structure to coarse
towards the plane. Each step is ``{width_um, mesh_um, mesh_edited}``. The first strip is ``width_um`` wide next to the
gap and the next one starts where it ends. Every strip is cut off the plane as its own ground object and meshed at its
own ``mesh_um``. By default that is half the cumulative width to the strip's far edge (``mesh_edited`` False, following
the widths), otherwise the user's own length (``mesh_edited`` True).

The output also has the totals ``band_um`` (the sum of the widths) and ``band_mesh_um`` / ``band_mesh_edited`` (the
first, finest step). A rule with a single band (``band_um``, ``band_mesh_um``, ``band_mesh_edited``, no ``band_steps``) is read as one
step.

``band_auto`` (``{profile, min_um, max_um, divisions, elements}``, or None for steps set by hand) makes the steps
instead (``auto_band_steps``). It gives ``divisions`` strips meshed from ``min_um`` next to the gap to ``max_um`` at the
outermost, growing linearly ('linear') or with the square ('quadratic') of the division's place. Each strip is
``elements`` of its own mesh lengths wide (default 2, two elements across every strip), so the band's width follows.

Band inside the metal
---------------------
``metal_band``, ``metal_band_steps`` and ``metal_band_auto`` do the same inside the metal, where the current crowds.
The strips run along the metal's edge, measured inward from it, each meshed at its own length. The steps are set by
hand (``{width_um, mesh_um, mesh_edited}``, by default half the distance from the edge to the strip's inner side) or
made from ``metal_band_auto`` like the ground band's. The rest of the metal (its core) keeps the rule's own meshing:
its length, width classes or cut regions.

``metal_band_exclude`` (``[[[x, y], [x, y]], ...]``, design units) lists edges of the metal the band leaves out. The
band runs along the others and ends square where an excluded edge starts. ``region_bands``
(``[{at: [x, y], mode: 'off' | 'own', metal_band_steps / metal_band_auto}]``) turns the band off for the cut region
holding ``at``, or gives it its own. Regions without an entry follow the rule's ``metal_band``. A region's band runs
along the metal's edges of its cut cell (the metal split by the cut lines), less the excluded ones. It runs along a cut
line only when that line is picked in ``metal_band_include`` (segments of the cut lines), and then on both sides of it.

Joins
-----
Where the selected metal continues into another component, such as a trace section joined to the next one, the band
stops at that join, as wide as the metal there. Each join has its own extension (um, default 0) that carries the band
that far past it along the neighbor, so one end can be extended and the other not. The joins are found from the
geometry and listed in the rule's ``band_joins`` (``[{at, line, extend_um}]``, design units). The values the user set
are ``band_extends`` (``[{at, extend_um, merge}]``), where an entry belongs to the join nearest ``at``.

``merge`` connects the band smoothly. At that join the band is grown from this metal and the neighbor's together, so
its strips run on through the join as one curve. It is cut at the join line with no extension, and meets the
neighbor's band (merged there too, with the same divisions) edge to edge. ``band_extend_um`` is the extension of every
join that has no entry of its own (default 0). The extension also lengthens the reach of the band's gap region by that
much.

Width classes
-------------
``subdivide`` and ``pieces`` split the metal by local width (``subdivide()``) instead of giving all of it one
``length_um``. Piece k covers the metal at least ``min_width_um`` wide and narrower than piece k+1's, meshed at its own
length (default its width / 2). The first piece, with ``min_width_um`` 0, is the narrowest metal at its narrowest width
/ 2. A launch pad then has the wide pad, the taper and the CPW stub each at their own size instead of all at the
stub's.

Cuts and overrides
------------------
``cuts`` are lines drawn in the viewer (design units, like junction wires) that split the metal further, after the
width classes or on their own. Each resulting region keeps its class's length unless the point of an entry in
``overrides`` (design units, inside the region) gives it another.

Virtual shapes
--------------
``virtual_shapes.py`` makes an open end's ground cutout a gap shape (component 'open end') and a drawn junction wire a
metal shape (component 'jj'). Both are picked with the Gap or Metal tool and ruled like any shape. A wire's rule also
takes cuts, width classes and the band.

Port rules
----------
Port rules (kind 'port', picked in Port mode, ``port_mesh.py``) put a length mesh on the sheet of a port object: a
drawn lumped port, a wave port, or a junction (its sheet or both SQUID arms, as a port or an RLC boundary). ``shapes``
is ``[[type, id]]`` with type 'port' (``ports[].id``) or 'jj' (``jj_points[].id``). ``length_um`` follows the object
until edited: half the integration line, or half a junction's smaller side. Wave ports also have ``local``, which
meshes only a window around the CPW whose margins are ``left_um`` to ``below_um``. Rules are the only place any fine
meshing is set.

Gap rules
---------
Gap rules (kind 'gap', picked in Gap mode) mesh the empty region of the chosen cutouts, that is the gap minus any metal
in it, at ``length_um`` (default the gap's width / 2). Cut lines and region overrides split it like a metal rule's
metal. A line drawn across a gap, the metal in it and the gap beyond cuts both gaps and leaves the metal alone, since
the gap region has no metal in it. On a solid metal layer the gap is filled with a vacuum object of the metal's
thickness, cut out of the vacuum box, with a length mesh inside it. On a 2D sheet layer a sheet covering the gap gets a
surface length mesh, like a band.
"""
from __future__ import annotations

import math

import numpy as np
import shapely
from shapely.ops import unary_union

from backend.services import virtual_shapes
from backend.services.geometry_export import um_per_unit

DEFAULT_BAND_UM = 10.0  # default ground band width, in um
MAX_BAND_STEPS = 20  # each strip is a separate object in AEDT
# Metal width / 2: two elements across.
N_ACROSS = 2
MIN_LEN_UM = 0.5  # smallest proposed mesh length, in um
# A width counts as the governing feature when it is found along at least this fraction of the edges.
SHARE = 0.1
# Proposed subdivision: width classes a factor of 4 apart, from the narrowest metal up to the widest.
SPLIT_FACTOR = 4.0


class MeshRuleError(ValueError):
    """A mesh rule that cannot be stored or applied, with a message for the user."""


def _key(s: dict) -> tuple[str, str]:
    """The (component, element) a rule uses to name a shape."""
    return (s['component'], s['element'])


def _metal_shapes(design: dict):
    """The shapes a metal rule can pick: metal that is not a helper, a junction or ground."""
    return [s for s in virtual_shapes.shapes(design)
            if not s['subtract'] and not s['helper'] and s['kind'] != 'junction' and s['polygons']
            and not s.get('ground')]


def _gap_shapes(design: dict):
    """The shapes a gap rule can pick: cutouts that are not helpers."""
    return [s for s in virtual_shapes.shapes(design) if s['subtract'] and not s['helper'] and s['polygons']]


def _all_metal(design: dict, layer: int):
    """Everything that is metal on a layer (design units): shapes, merged
    ones and the ground plane."""
    from backend.services.geometry_export import geom_from_polygons

    geoms = [geom_from_polygons(s['polygons']) for s in virtual_shapes.shapes(design)
             if s['layer'] == layer and not s['subtract'] and not s['helper'] and s['kind'] != 'junction'
             and s['polygons']]
    geoms += [geom_from_polygons(g['polygons']) for g in design.get('ground') or [] if g['layer'] == layer]
    return unary_union(geoms) if geoms else None


def gap_region(design: dict, shapes: list, layer: int | None = None) -> dict:
    """The empty part of the chosen gap shapes (design units), per layer:
    {layer: geometry} - the cutouts minus any metal inside them."""
    from backend.services.geometry_export import geom_from_polygons

    keys = {tuple(k) for k in shapes}
    by_layer: dict[int, list] = {}
    for s in _gap_shapes(design):
        if _key(s) in keys and (layer is None or s['layer'] == layer):
            by_layer.setdefault(s['layer'], []).append(geom_from_polygons(s['polygons']))
    out = {}
    for lay, geoms in by_layer.items():
        g = unary_union(geoms)
        metal = _all_metal(design, lay)
        if metal is not None:
            g = g.difference(metal)
        g = shapely.make_valid(g)
        polys = [q for q in getattr(g, 'geoms', [g]) if q.geom_type == 'Polygon' and q.area > 0]
        if polys:
            out[lay] = unary_union(polys)
    return out


def gap_width_um(region_um) -> float | None:
    """A gap's width (um): measured across it like a metal width
    (mesh_features, the width found along at least SHARE of its edges - a
    CPW's gap next to a wide qubit cutout is the CPW's), else 2 x area /
    perimeter of its narrowest piece."""
    from backend.services import mesh_features

    polys = [q for q in getattr(region_um, 'geoms', [region_um]) if q.geom_type == 'Polygon' and q.area > 1e-6]
    if not polys:
        return None
    feats = mesh_features.edge_features(polys, widths_only=True)
    if feats is not None:
        a, b, _, feature = feats
        f = mesh_features.governing_feature(feature, np.hypot(*(b - a).T), SHARE)
        if math.isfinite(f):
            return float(f)
    return min(2 * q.area / q.length for q in polys)


def _label(keys: list) -> str:
    """A proposed rule's label: its components, and the elements too when it is on one component."""
    components = sorted({c for c, _ in keys})
    label = ', '.join(components)
    if len(components) == 1:
        label += f" · {', '.join(e for _, e in keys)}"
    return label


def _propose_gaps(design: dict, picked: list[dict]) -> list[dict]:
    """One gap rule per layer of the picked cutouts, sized from the gap's width."""
    from backend.services.gds_export import _um

    scale = um_per_unit(design)
    rules = []
    for layer in sorted({s['layer'] for s in picked}):
        keys = sorted({_key(s) for s in picked if s['layer'] == layer})
        region = gap_region(design, keys, layer).get(layer)
        if region is None:
            continue
        w = gap_width_um(_um(region, scale))
        label = 'gap: ' + _label(keys)
        rules.append({'kind': 'gap', 'shapes': [list(k) for k in keys], 'layer': layer,
                      'length_um': round(max(MIN_LEN_UM, w / N_ACROSS), 3) if w else 5.0,
                      'length_edited': False, 'feature_um': round(w, 3) if w else None, 'band': False,
                      'band_um': DEFAULT_BAND_UM, 'band_mesh_um': None, 'band_mesh_edited': False,
                      'label': label, 'subdivide': False, 'pieces': []})
    if not rules:
        raise MeshRuleError('The selected gaps are completely filled with metal - nothing to mesh.')
    return rules


def propose(design: dict, shape_ids: list[int]) -> list[dict]:
    """Rules for the selected shapes: one per connected metal body they
    belong to (a qubit's cross, its claw and its drive stub are separate
    bodies), each with a mesh length sized from that body's own features.
    Selected gaps (cutouts) get one gap rule per layer."""
    by_id = {s['id']: s for s in virtual_shapes.shapes(design)}
    gap_ids = {s['id'] for s in _gap_shapes(design)}
    gaps = [by_id[i] for i in shape_ids if i in gap_ids]
    metal_ids = {s['id'] for s in _metal_shapes(design)}
    if gaps and not any(i in metal_ids for i in shape_ids):
        return _propose_gaps(design, gaps)
    return _propose_metal(design, shape_ids) + (_propose_gaps(design, gaps) if gaps else [])


def _propose_metal(design: dict, shape_ids: list[int]) -> list[dict]:
    """One metal rule per connected body the picked shapes belong to, sized from that body's selected edges."""
    from backend.services.gds_export import _um
    from backend.services.geometry_export import geom_from_polygons
    from backend.services import mesh_features

    by_id = {s['id']: s for s in virtual_shapes.shapes(design)}
    metal_ids = {s['id'] for s in _metal_shapes(design)}
    picked = [by_id[i] for i in shape_ids if i in by_id and i in metal_ids]
    if not picked:
        raise MeshRuleError('Select metal shapes (not cutouts, junctions or ground) to fine-mesh.')
    scale = um_per_unit(design)
    rules = []
    for layer in sorted({s['layer'] for s in picked}):
        geoms = [_um(geom_from_polygons(s['polygons']), scale) for s in _metal_shapes(design) if s['layer'] == layer]
        ground = [_um(geom_from_polygons(g['polygons']), scale) for g in design.get('ground') or [] if g['layer'] == layer]
        union = unary_union(geoms + ground)
        parts = [p for p in getattr(union, 'geoms', [union]) if not p.is_empty and p.area > 0]
        gplane = unary_union(ground) if ground else None
        is_ground = [bool(gplane is not None and gplane.intersection(p).area > 1e-9 * p.area) for p in parts]
        mine = [(s, _um(geom_from_polygons(s['polygons']), scale)) for s in picked if s['layer'] == layer]
        # Selected shapes grouped by the body they are part of.
        groups: dict[int, list] = {}
        for s, g in mine:
            for k, part in enumerate(parts):
                if part.intersects(g) and part.intersection(g).area > 0:
                    groups.setdefault(k, []).append((s, g))
                    break
        if not groups:
            continue
        sel_of = {k: unary_union([g for _, g in v]) for k, v in groups.items()}
        near_of = {k: sel.buffer(0.5) for k, sel in sel_of.items()}

        def measure(owner, mid):
            # Only the selected metal's own edges count. A pad joined to its CPW is one body, but only the pad's
            # edges are measured; the rest of the chip is just a target.
            m = np.zeros(len(owner), dtype=bool)
            for k in groups:
                m |= (owner == k) & shapely.contains_xy(near_of[k], mid[:, 0], mid[:, 1])
            return m

        feats = mesh_features.edge_features(parts, measure=measure, widths_only=True)
        if feats is None:
            continue
        a, b, owner, feature = feats
        length = np.hypot(*(b - a).T)
        for k, members in sorted(groups.items(), key=lambda kv: kv[1][0][0]['id']):
            m = owner == k
            mids = (a[m] + b[m]) / 2
            near = shapely.contains_xy(near_of[k], mids[:, 0], mids[:, 1])
            f = mesh_features.governing_feature(feature[m][near], length[m][near], SHARE) if near.any() else math.inf
            f = f if math.isfinite(f) else None
            # Subdividing starts from the true narrowest metal (a launch pad's
            # short CPW stub), which the length-weighted quantile ignores.
            fin = feature[m][near][np.isfinite(feature[m][near])] if near.any() else np.array([])
            narrowest = float(fin.min()) if fin.size else f
            keys = sorted({_key(s) for s, _ in members})
            label = _label(keys)
            rules.append({'kind': 'metal', 'shapes': keys, 'length_um': round(max(MIN_LEN_UM, f / N_ACROSS), 3) if f else 5.0,
                          'length_edited': False, 'feature_um': round(f, 3) if f else None, 'band': False,
                          'band_um': DEFAULT_BAND_UM, 'band_mesh_um': auto_band_mesh_um(DEFAULT_BAND_UM),
                          'band_mesh_edited': False, 'label': label,
                          'ground_body': bool(is_ground[k]), 'subdivide': False,
                          'pieces': propose_pieces(sel_of[k], narrowest)})
    if not rules:
        raise MeshRuleError('The selected shapes are not part of any metal body.')
    return rules


def _opening(geom, radius: float, min_area: float):
    """The metal at least 2 * radius wide: the points a disk of that radius
    covers while staying inside (morphological opening). A disk misses a
    rectangle's corners - small separate patches (a corner loses
    ~0.21 r^2) go back to the wide part; a taper's narrow end and a stub are
    one larger piece and stay out."""
    wide = geom.buffer(-radius, quad_segs=8).buffer(radius, quad_segs=8).intersection(geom)
    if wide.is_empty:
        return wide
    lost = _polys(geom.difference(wide), min_area)
    corners = [g for g in lost if g.area <= 0.3 * radius * radius and g.distance(wide) < 1e-6 * radius]
    return unary_union([wide] + corners) if corners else wide


def _polys(geom, min_area: float) -> list:
    """The polygons of a geometry larger than min_area."""
    return [g for g in getattr(geom, 'geoms', [geom]) if g.geom_type == 'Polygon' and g.area > min_area]


def subdivide(sel, thresholds: list[float]) -> list:
    """`sel` split by local width: [narrower than thresholds[0], at least
    thresholds[0] (and narrower than thresholds[1]), ...] - one geometry per
    class (possibly empty), together exactly `sel`. Each class above the
    first is the opening at its width minus the wider classes; each is grown
    by a hair and clipped to `sel` so no sliver is left between neighbors.
    The cuts between classes are then straightened (_straighten): a straight
    line across a taper, not the disk's arc."""
    x0, y0, x1, y1 = sel.bounds
    size = max(x1 - x0, y1 - y0, 1e-12)
    eps = 1e-6 * size
    min_area = (1e-4 * size) ** 2
    wider = None
    classes = []
    for t in sorted(thresholds, reverse=True):
        cls = unary_union(_polys(_opening(sel, t / 2, min_area).buffer(eps, join_style='mitre').intersection(sel),
                                 min_area))
        if wider is not None:
            cls = unary_union(_polys(cls.difference(wider), min_area))
        classes.append(cls)
        wider = cls if wider is None else wider.union(cls)
    rest = sel if wider is None else sel.difference(wider)
    classes.append(unary_union([g for g in _polys(rest, min_area) if not g.buffer(-2 * eps).is_empty]))
    classes = _absorb_slivers(classes[::-1], sorted(thresholds), eps)
    classes = _straighten(classes, sel, sorted(thresholds), eps)
    return [shapely.make_valid(c) if not c.is_empty else c for c in classes]


def _straighten(classes: list, sel, thresholds: list[float], eps: float) -> list:
    """Straight cuts between the width classes: every boundary between two
    classes (a disk's arc across a taper) is replaced by the straight line
    between its two ends on the metal outline. The metal is split along
    those lines and each piece goes to the class holding most of it - so
    the pieces are bounded by the outline and straight cuts only. Classes
    narrowest first; returned in the same order."""
    from shapely.geometry import LineString, Polygon
    from shapely.ops import linemerge, split

    def norm(g):  # polygons only
        g = shapely.make_valid(g) if not g.is_empty else g
        ps = _polys(g, 0.0) if not g.is_empty else []
        return unary_union(ps) if ps else Polygon()

    classes = [norm(c) for c in classes]
    outline = sel.boundary.buffer(10 * eps)
    cuts = []
    for c in classes:
        if c.is_empty:
            continue
        inner = c.boundary.difference(outline)
        if inner.is_empty:
            continue
        merged = linemerge(inner) if inner.geom_type == 'MultiLineString' else inner
        for arc in getattr(merged, 'geoms', [merged]):
            if arc.geom_type != 'LineString' or arc.length < 100 * eps:
                continue
            a, b = np.array(arc.coords[0]), np.array(arc.coords[-1])
            d = b - a
            n = float(np.hypot(*d))
            if n < 100 * eps:
                continue
            # Past the outline at both ends (the ends were trimmed 10 eps off it).
            ext = d / n * 30 * eps
            cuts.append(LineString([tuple(a - ext), tuple(b + ext)]))
    if not cuts:
        return classes
    pieces = [sel] if sel.geom_type == 'Polygon' else list(sel.geoms)
    for cut in cuts:
        nxt = []
        for p in pieces:
            if p.intersects(cut):
                nxt.extend(g for g in split(p, cut).geoms if g.geom_type == 'Polygon')
            else:
                nxt.append(p)
        pieces = nxt

    def owner(p):
        # A piece goes by its own width (the widest circle inside it) to the widest class it is at least as wide
        # as, among the classes it overlaps.
        width = 2 * shapely.maximum_inscribed_circle(p).length
        near = [k for k in range(len(classes)) if not classes[k].is_empty and p.intersection(classes[k]).area > 0]
        fits = [k for k in near if k == 0 or thresholds[k - 1] <= width * (1 + 1e-6)]
        return max(fits) if fits else min(near, default=0)

    owners = [owner(p) for p in pieces]
    return [norm(unary_union([p for p, o in zip(pieces, owners) if o == k])) for k in range(len(classes))]


def _absorb_slivers(classes: list, thresholds: list[float], eps: float) -> list:
    """Pieces much thinner than their class (the thin strip a disk misses
    along an obtuse corner - where a pad's side meets its taper) join the
    neighboring class they share the most edge with. Class k >= 1 should be
    at least thresholds[k-1] wide; the narrowest class, as wide as its widest
    piece."""
    def diam(g):
        return 2 * shapely.maximum_inscribed_circle(g).length

    polys = [list(getattr(c, 'geoms', [c])) if not c.is_empty else [] for c in classes]
    for k, ps in enumerate(polys):
        if not ps:
            continue
        ref = thresholds[k - 1] if k >= 1 else max(diam(g) for g in ps)
        keep = []
        for g in ps:
            if diam(g) >= 0.5 * ref or len(classes) < 2:
                keep.append(g)
                continue
            grown = g.buffer(2 * eps)
            shared = [(unary_union(polys[j]).intersection(grown).area if polys[j] else 0.0, j)
                      for j in range(len(polys)) if j != k]
            area, j = max(shared)
            if area > 0:
                polys[j] = list(getattr(unary_union(polys[j] + [g]), 'geoms', [unary_union(polys[j] + [g])]))
            else:
                keep.append(g)
        polys[k] = keep
    return [unary_union(ps) if ps else classes[0].__class__() for ps in polys]


def propose_pieces(sel, narrowest: float | None) -> list[dict]:
    """The narrowest metal (min_width_um 0) at its width / N_ACROSS, then
    width classes SPLIT_FACTOR apart up to the widest metal, each at its
    width / N_ACROSS - only classes with metal in them."""
    if not narrowest or sel.is_empty:
        return []
    widest = 2 * shapely.maximum_inscribed_circle(sel).length
    ts, t = [], narrowest * SPLIT_FACTOR
    while t < 0.9 * widest:
        ts.append(round(t, 3))
        t *= SPLIT_FACTOR
    # The widest metal (a launch pad's rectangle) its own class when it is
    # well above the last one.
    top = 0.8 * widest
    if top >= 2 * (ts[-1] if ts else narrowest):
        ts.append(round(top, 3))
    classes = subdivide(sel, ts) if ts else [sel]
    base = {'min_width_um': 0.0, 'length_um': round(max(MIN_LEN_UM, narrowest / N_ACROSS), 3),
            'length_edited': False, 'feature_um': round(narrowest, 3)}
    return [base] + [{'min_width_um': t, 'length_um': round(t / N_ACROSS, 3), 'length_edited': False}
                     for t, cls in zip(ts, classes[1:]) if not cls.is_empty]


def _pieces(rule: dict) -> list[dict]:
    """The rule's width classes, narrowest first."""
    return sorted(rule.get('pieces') or [], key=lambda p: p['min_width_um'])


def _cuts_and_overrides(r: dict, i: int) -> tuple[list, list]:
    """A rule's drawn cut lines (design units, 2+ points each) and its region overrides ({at, length_um})."""
    cuts = []
    for c in r.get('cuts') or []:
        pts = [[float(x), float(y)] for x, y in c]
        if len(pts) >= 2:
            cuts.append(pts)
    overrides = []
    for o in r.get('overrides') or []:
        m = float(o.get('length_um') or 0)
        if m <= 0:
            raise MeshRuleError(f'Mesh rule {i + 1}: a region mesh length must be positive.')
        overrides.append({'at': [float(o['at'][0]), float(o['at'][1])], 'length_um': m})
    return cuts, overrides


def metal_lengths(rule: dict) -> list[float]:
    """Every mesh length the rule puts on metal."""
    pieces = _pieces(rule) if rule.get('subdivide') else []
    return ([p['length_um'] for p in pieces] or [rule['length_um']]) + \
        [o['length_um'] for o in rule.get('overrides') or []]


def _split_by(poly, line):
    """`poly` cut along a drawn polyline (its ends pushed a little further,
    so a line snapped onto the outline cuts right through it)."""
    from shapely.geometry import LineString
    from shapely.ops import split

    pts = np.asarray(line.coords, dtype=float)
    x0, y0, x1, y1 = poly.bounds
    ext = 1e-3 * max(x1 - x0, y1 - y0, 1e-12)
    for end, nxt in ((0, 1), (-1, -2)):
        d = pts[end] - pts[nxt]
        n = float(np.hypot(*d))
        if n > 0:
            pts[end] = pts[end] + d / n * ext
    try:
        return [g for g in split(poly, LineString(pts)).geoms if g.geom_type == 'Polygon']
    except Exception:
        return [poly]


def mesh_regions(rule: dict, sel, per_um: float = 1.0, xform=None) -> list[dict]:
    """What the rule meshes, as [{'geom', 'mesh_um', 'k', 'tag', 'at',
    'overridden'}]: the selection's width classes (subdivide; else the whole
    selection, class 0), each cut further by the drawn cuts. `sel` in units
    with per_um of them per um; xform maps design-unit points (cuts,
    overrides) into those units (identity when None). 'at' is a point inside
    the region, in sel units."""
    from shapely.geometry import LineString, Point

    xf = xform or (lambda x, y: (x, y))
    pieces = _pieces(rule) if rule.get('subdivide') else []
    if len(pieces) >= 2:
        classes = subdivide(sel, [p['min_width_um'] * per_um for p in pieces[1:]])
        lengths = [p['length_um'] for p in pieces]
    else:
        classes, lengths = [sel], [pieces[0]['length_um'] if pieces else rule['length_um']]
    cuts = [LineString([xf(*p) for p in c]) for c in rule.get('cuts') or [] if len(c) >= 2]
    overrides = [(Point(xf(*o['at'])), o['length_um'], i) for i, o in enumerate(rule.get('overrides') or [])]
    out = []
    for k, (cls, length) in enumerate(zip(classes, lengths)):
        polys = [g for g in getattr(cls, 'geoms', [cls]) if g.geom_type == 'Polygon' and not g.is_empty]
        for cut in cuts:
            polys = [q for g in polys for q in (_split_by(g, cut) if g.intersects(cut) else [g])]
        for g in polys:
            at = g.representative_point()
            own = next(((m, i) for pt, m, i in overrides if g.contains(pt)), None)
            out.append({'geom': g, 'mesh_um': own[0] if own else length, 'k': k, 'class_mesh_um': length,
                        'overridden': own is not None, 'override': own[1] if own else None, 'at': (at.x, at.y)})
    # Stable order: class, then position (bottom-left first).
    out.sort(key=lambda r: (r['k'], round(r['at'][1], 9), round(r['at'][0], 9)))
    for n, r in enumerate(out):
        r['tag'] = f"{rule['name']} r{n + 1}"
    return out


def _pocket(sel, ground_plane, chip, extend: float = 0.0):
    """The gap around the selected metal: the non-ground area touching it,
    kept within reach of the selection (its largest outline-to-plane
    distance) - a qubit's whole cutout, a launch pad's cutout plus the start
    of its CPW gap, a trace's gap along the trace. `extend` lengthens that
    reach (the band's extension, see _cutter_of)."""
    from shapely.geometry import box

    rings = [g.exterior for g in getattr(sel, 'geoms', [sel]) if g.geom_type == 'Polygon']
    pts = []
    for ring in rings:
        pts += [ring.interpolate(t, normalized=True) for t in np.linspace(0, 1, 1000, endpoint=False)]
    gap = float(np.max(shapely.distance(np.array(pts, dtype=object), ground_plane))) if pts else 0.0
    x0, y0, x1, y1 = sel.bounds
    eps = 1e-3 * max(x1 - x0, y1 - y0, 1e-12)
    # Mitered and 1.5 x the gap: reaches every corner of the pocket (a corner
    # can be ~1.4 gaps from the nearest metal; short of it the band falls
    # apart there).
    reach = sel.buffer(1.5 * gap + extend + eps, join_style='mitre', mitre_limit=5.0)
    if chip is not None:
        reach = reach.intersection(box(*chip))
    free = reach.difference(ground_plane)
    near = [g for g in getattr(free, 'geoms', [free]) if g.geom_type == 'Polygon' and g.intersects(sel)]
    return unary_union(near + [sel])


def _joins(sel, others) -> list[dict]:
    """Where the selected metal continues into another component's metal (a trace section joined to the next one,
    a launch pad to its line): [{'at': (x, y), 'length', 'd' (along the join), 'n' (across it, into the neighbor),
    'line': ((x, y), (x, y))}] in the units of `sel`, ordered bottom to top, then left to right. A corner touching a
    corner is not a join."""
    if others is None or others.is_empty or sel.is_empty:
        return []
    x0, y0, x1, y1 = sel.bounds
    size = max(x1 - x0, y1 - y0, 1e-12)
    tol = 1e-4 * size
    touch = sel.buffer(tol).intersection(others.buffer(tol))
    found = []
    for c in getattr(touch, 'geoms', [touch]):
        if c.geom_type != 'Polygon' or c.area <= 0:
            continue
        rect = list(c.minimum_rotated_rectangle.exterior.coords)[:4]
        sides = [(np.hypot(rect[k + 1][0] - rect[k][0], rect[k + 1][1] - rect[k][1]), k) for k in range(3)]
        length, k = max(sides)
        if length < 6 * tol:
            continue
        d = np.array([rect[k + 1][0] - rect[k][0], rect[k + 1][1] - rect[k][1]]) / length
        n = np.array([-d[1], d[0]])
        p = np.array([c.centroid.x, c.centroid.y])
        near_sel = sel.intersection(c.buffer(max(length, 4 * tol) * 2))
        if near_sel.is_empty:
            continue
        if np.dot([near_sel.centroid.x - p[0], near_sel.centroid.y - p[1]], n) > 0:
            n = -n  # point away from the selected metal, into the neighbor
        a, b = p - d * length / 2, p + d * length / 2
        found.append({'at': (float(p[0]), float(p[1])), 'length': float(length), 'd': d, 'n': n,
                      'line': ((float(a[0]), float(a[1])), (float(b[0]), float(b[1]))), 'size': size})
    found.sort(key=lambda j: (round(j['at'][1] / size, 6), round(j['at'][0] / size, 6)))
    return found


def _extension_for(join: dict, entries, default: float = 0.0):
    """The extension of a join: the value of the entry (x, y, value) nearest it, within the join's own length, else
    `default`. Returns (value, whether an entry of its own was found)."""
    e = _entry_for(join, entries)
    return (float(e[2]), True) if e is not None else (float(default), False)


def _entry_for(join: dict, entries):
    """The entry (x, y, value[, merge]) nearest the join, within its own length, or None."""
    best = None
    for e in entries or ():
        dist = float(np.hypot(e[0] - join['at'][0], e[1] - join['at'][1]))
        if dist <= max(join['length'], 1e-3 * join['size']) and (best is None or dist < best[0]):
            best = (dist, e)
    return best[1] if best else None


def _merged(join: dict, entries) -> bool:
    """Is the band connected smoothly at this join (its entry's merge flag)?"""
    e = _entry_for(join, entries)
    return bool(e is not None and len(e) > 3 and e[3])


def _cutter_of(joins: list[dict], extensions: list[float]):
    """Everything beyond the joins: a half-plane across each, on the neighbor's side, moved on by its extension - or
    None without joins. The band is cut by it, so it stops there (or that much further on)."""
    from shapely.geometry import Polygon

    cutters = []
    for j, e in zip(joins, extensions):
        p, d, n = np.array(j['at']), j['d'], j['n']
        big = 100 * j['size']
        o = p + n * e
        cutters.append(Polygon([o - d * big, o + d * big, o + d * big + n * big, o - d * big + n * big]))
    return unary_union(cutters) if cutters else None


def _band(sel, width: float, ground_plane, chip, pocket=None, cutter=None):
    """The region refined around the selected metal: its gap (_pocket) grown
    by `width`, so the ground inside it is a strip `width` wide all along the
    gap edge. Mitered: a corner of the gap gives a sharp corner of the band,
    and a curved gap (a CPW bend, drawn as many short segments at small
    angles) gives a band following the same curve. Returned filled - only
    the ground inside it becomes the band (_ground_strips). `pocket` is the
    gap when already known (_band_rings grows it several times); `cutter`
    (_cutter_of) is cut off the grown region, so growing does not carry it
    back past a join."""
    if ground_plane is None or ground_plane.is_empty:
        grown = sel.buffer(width, join_style='mitre', mitre_limit=5.0)
    else:
        if pocket is None:
            pocket = _pocket(sel, ground_plane, chip)
        grown = pocket.buffer(width, join_style='mitre', mitre_limit=5.0)
        if chip is not None:
            from shapely.geometry import box

            grown = grown.intersection(box(*chip))
    return grown if cutter is None else grown.difference(cutter)


def _band_rings(sel, widths: list[float], ground_plane, chip, others=None, extends=(), default: float = 0.0) -> list:
    """The concentric strips of a gradient band, nearest the structure first: strip k is the region between the gap
    grown by widths[0] + ... + widths[k-1] and by widths[0] + ... + widths[k] (the first: from the metal itself).
    Same units as `sel`; the strips do not overlap and together are what a single band of the total width would be.
    `others` (the other metal of the layer) makes the band stop at every join with it; `extends` ([(x, y, value)],
    each for the join nearest (x, y)) and `default` (the rest) carry it on past a join by that much."""
    joins = _joins(sel, others)
    merged = [_merged(j, extends) for j in joins]
    # a join connected smoothly: no extension, cut right at it
    exts = [0.0 if m else _extension_for(j, extends, default)[0] for j, m in zip(joins, merged)]
    cutter = _cutter_of(joins, exts)
    pocket = None
    if not (ground_plane is None or ground_plane.is_empty):
        base = sel
        if any(merged) and others is not None:
            # ... and grown from this metal and the neighbor's there together, so the strips curve on through it
            from shapely.geometry import LineString

            lines = [LineString(j['line']) for j, m in zip(joins, merged) if m]
            near = [p for p in getattr(others, 'geoms', [others]) if p.geom_type == 'Polygon'
                    and any(p.distance(ln) <= 1e-3 * max(ln.length, 1e-12) for ln in lines)]
            base = unary_union([sel, *near])
        pocket = _pocket(base, ground_plane, chip, max(exts, default=0.0))
        # cut before growing only at the joins it stops at: a smooth join is cut after (in _band), so the strips
        # grow from both sides of it first
        stop = _cutter_of([j for j, m in zip(joins, merged) if not m], [e for e, m in zip(exts, merged) if not m])
        if stop is not None:
            pocket = pocket.difference(stop)
    rings, inner, total = [], sel, 0.0
    for w in widths:
        total += w
        outer = _band(sel, total, ground_plane, chip, pocket, cutter)
        rings.append(outer.difference(inner))
        inner = outer
    return rings


def auto_step_mesh_um(far_edge_um: float) -> float:
    """The proposed mesh length of a band strip: half the distance from the gap to the strip's far edge. With one
    strip that is what a band always had (band width / 2); further out the strips get coarser, a gradient."""
    return auto_band_mesh_um(far_edge_um)


def band_steps_of(rule: dict) -> list[dict]:
    """The strips of a rule's band, as normalize() leaves them: [{width_um, mesh_um, mesh_edited, from_um, to_um}]."""
    steps = rule.get('band_steps')
    if steps:
        if all('mesh_um' in st and 'to_um' in st for st in steps):
            return steps
        return _normalize_steps(rule, 0, 0.0, None, False)  # divisions that only have widths (and maybe lengths)
    width = float(rule.get('band_um') or DEFAULT_BAND_UM)
    return [{'width_um': width, 'mesh_um': band_mesh_um(rule), 'mesh_edited': bool(rule.get('band_mesh_edited')),
             'from_um': 0.0, 'to_um': width}]


BAND_PROFILES = ('linear', 'quadratic')


MAX_BAND_ELEMENTS = 10  # elements across a strip of an automatic band


def normalize_band_auto(raw, i: int) -> dict | None:
    """A rule's automatic band ({profile, min_um, max_um, divisions, elements}), checked; None: set by hand."""
    if not raw:
        return None
    try:
        auto = {'profile': str(raw.get('profile') or 'linear'), 'min_um': float(raw['min_um']),
                'max_um': float(raw['max_um']), 'divisions': int(raw['divisions']),
                'elements': int(raw.get('elements') if raw.get('elements') not in (None, '') else 2)}
    except (KeyError, TypeError, ValueError) as exc:
        raise MeshRuleError(f'Mesh rule {i + 1}: an automatic band needs a min and max mesh size, a number of '
                            'divisions and of elements across each.') from exc
    if auto['profile'] not in BAND_PROFILES:
        raise MeshRuleError(f"Mesh rule {i + 1}: the band gradient is linear or quadratic, not {auto['profile']!r}.")
    if not 1 <= auto['elements'] <= MAX_BAND_ELEMENTS:
        raise MeshRuleError(f'Mesh rule {i + 1}: a band division is 1 to {MAX_BAND_ELEMENTS} elements across.')
    if not 0 < auto['min_um'] <= auto['max_um']:
        raise MeshRuleError(f'Mesh rule {i + 1}: the band mesh sizes need 0 < min <= max.')
    if not 1 <= auto['divisions'] <= MAX_BAND_STEPS:
        raise MeshRuleError(f'Mesh rule {i + 1}: a band has 1 to {MAX_BAND_STEPS} divisions.')
    return auto


def auto_band_steps(auto: dict) -> list[dict]:
    """The strips of an automatic band: `divisions` strips meshed from min_um (the strip next to the gap) to max_um
    (the outermost) - h_k = min + (max - min) * t_k (linear) or * t_k^2 (quadratic), t_k = k / (divisions - 1) - each
    `elements` of its mesh lengths wide (w_k = elements * h_k: linear 1, 2, 3, 4 um with 2 elements gives strips
    2, 4, 6, 8 um wide), one after the other from the gap's edge."""
    n, e = auto['divisions'], auto.get('elements') or 2
    lo, hi = auto['min_um'], auto['max_um']
    steps, far = [], 0.0
    for k in range(n):
        t = k / (n - 1) if n > 1 else 0.0
        f = t * t if auto['profile'] == 'quadratic' else t
        h = lo + (hi - lo) * f
        start, far = far, far + e * h
        steps.append({'width_um': round(e * h, 6), 'mesh_um': round(h, 6), 'mesh_edited': True,
                      'from_um': round(start, 6), 'to_um': round(far, 6)})
    return steps


def _normalize_steps(r: dict, i: int, band_um: float, band_mesh, band_mesh_edited: bool) -> list[dict]:
    """The band strips set by hand, checked, with each strip's start and end distance from the gap (um).

    A rule without ``band_steps`` is read as one strip of ``band_um`` meshed at ``band_mesh``. A strip whose
    length is not the user's is meshed at ``auto_step_mesh_um`` of its far edge.
    """
    raw = r.get('band_steps')
    single_band = not raw
    if not raw:
        raw = [{'width_um': band_um, 'mesh_um': band_mesh, 'mesh_edited': band_mesh_edited}]
    if not isinstance(raw, list) or len(raw) > MAX_BAND_STEPS:
        raise MeshRuleError(f'Mesh rule {i + 1}: a band has 1 to {MAX_BAND_STEPS} divisions.')
    steps, far = [], 0.0
    for k, st in enumerate(raw, 1):
        w = float(st.get('width_um') if st.get('width_um') is not None else 0)
        # A rule without steps and with its band off may keep a zero width.
        if not w > 0 and not (single_band and not r.get('band', True)):
            raise MeshRuleError(f'Mesh rule {i + 1}: band division {k} needs a positive width.')
        m = st.get('mesh_um')
        m = None if m in (None, '') else float(m)
        if m is not None and m <= 0:
            raise MeshRuleError(f'Mesh rule {i + 1}: band division {k} needs a positive mesh length.')
        # A length without a mesh_edited flag counts as the user's.
        edited = bool(st.get('mesh_edited', m is not None)) and m is not None
        start, far = far, far + w
        steps.append({'width_um': w, 'mesh_um': m if edited else auto_step_mesh_um(far), 'mesh_edited': edited,
                      'from_um': round(start, 6), 'to_um': round(far, 6)})
    return steps


def auto_band_mesh_um(band_um: float) -> float:
    """The proposed band mesh length: half the band width."""
    return round(max(MIN_LEN_UM, band_um / 2), 3)


def band_mesh_um(rule: dict) -> float:
    """The mesh length of a rule's one-strip ground band: the user's, else band width / 2 (a band with several strips has one length per strip: band_steps_of)."""
    if rule.get('band_mesh_edited') and rule.get('band_mesh_um'):
        return float(rule['band_mesh_um'])
    return auto_band_mesh_um(float(rule.get('band_um') or DEFAULT_BAND_UM))


def _pt(xy):
    """A shapely Point at the (x, y) pair."""
    from shapely.geometry import Point

    return Point(float(xy[0]), float(xy[1]))


def _inner_steps(src: dict, r: dict, i: int, length: float) -> tuple[dict | None, list[dict]]:
    """(metal_band_auto, metal_band_steps) of a band inside the metal set on `src` (the rule `r` itself, or one of its
    region_bands entries), checked: the steps from the automatic band when there is one, else the divisions set by hand
    (default: one strip, _default_metal_band_um)."""
    auto = normalize_band_auto(src.get('metal_band_auto'), i)
    raw = src.get('metal_band_steps') or [{'width_um': _default_metal_band_um({**r, 'length_um': length})}]
    return auto, (auto_band_steps(auto) if auto else _normalize_steps({'band_steps': raw}, i, 0.0, None, False))


def _segments(entries, i: int, what: str) -> list:
    """Segments [[[x, y], [x, y]], ...] as floats, checked: each needs its two ends."""
    out = []
    for e in entries or []:
        try:
            (ax, ay), (bx, by) = e
            out.append([[float(ax), float(ay)], [float(bx), float(by)]])
        except (TypeError, ValueError) as exc:
            raise MeshRuleError(f'Mesh rule {i + 1}: {what} needs its two ends.') from exc
    return out


def _inner_band_fields(r: dict, i: int, length: float) -> dict:
    """A rule's band inside its metal (or, for a gap rule, inside its gap), checked: metal_band, metal_band_steps (from
    metal_band_auto when automatic; default one strip), metal_band_auto, metal_band_exclude (edges left out),
    region_bands (per cut region: off or its own)."""
    metal_band_auto, metal_steps = _inner_steps(r, r, i, length)
    exclude = _segments(r.get('metal_band_exclude'), i, 'an excluded edge')
    include = _segments(r.get('metal_band_include'), i, 'a cut line with a band')
    region_bands = []
    for e in r.get('region_bands') or []:
        mode = e.get('mode') or 'own'
        if mode not in ('off', 'own'):
            raise MeshRuleError(f'Mesh rule {i + 1}: a region band is off or its own, not {mode!r}.')
        entry = {'at': [float(e['at'][0]), float(e['at'][1])], 'mode': mode}
        if mode == 'own':
            entry['metal_band_auto'], entry['metal_band_steps'] = _inner_steps(e, r, i, length)
        region_bands.append(entry)
    return {'metal_band': bool(r.get('metal_band')), 'metal_band_steps': metal_steps, 'metal_band_auto': metal_band_auto,
            'metal_band_exclude': exclude, 'metal_band_include': include, 'region_bands': region_bands}


def _claim_name(name: str, names: set) -> None:
    """Takes `name` for a rule (into `names`); a name already taken is refused."""
    if name in names:
        raise MeshRuleError(f'Two mesh rules are named {name}.')
    names.add(name)


def _normalize_gap_rule(r: dict, i: int, name: str, shapes: list, length: float) -> dict:
    """The stored form of a gap rule."""
    cuts, overrides = _cuts_and_overrides(r, i)
    return {'kind': 'gap', 'id': str(r.get('id') or f'm{i + 1}'), 'name': name, 'shapes': shapes,
            'layer': r.get('layer'), 'length_um': length, 'length_edited': bool(r.get('length_edited')),
            'feature_um': r.get('feature_um'),
            'label': r.get('label') or 'gap: ' + ', '.join(sorted({c for c, _ in shapes})),
            'band': False, 'band_um': DEFAULT_BAND_UM, 'band_mesh_um': None, 'band_mesh_edited': False,
            'band_steps': [], 'band_extend_um': 0.0, 'band_extends': [], 'band_joins': [], 'subdivide': False,
            'pieces': [], 'cuts': cuts, 'overrides': overrides,
            # A band inside the gap, along its edges. There is no band outside: the metal's rules have that.
            **_inner_band_fields(r, i, length)}


def _normalize_extends(r: dict, i: int) -> tuple[float, list[dict]]:
    """The rule's default band extension (um) and its per-join extensions, checked to be non-negative."""
    extend = r.get('band_extend_um')
    extend = 0.0 if extend in (None, '') else float(extend)
    if not extend >= 0:
        raise MeshRuleError(f'Mesh rule {i + 1}: the band extension cannot be negative.')
    extends = []
    for entry in r.get('band_extends') or []:
        value = float(entry.get('extend_um') or 0)
        if not value >= 0:
            raise MeshRuleError(f'Mesh rule {i + 1}: the band extension cannot be negative.')
        extends.append({'at': [float(entry['at'][0]), float(entry['at'][1])], 'extend_um': value,
                        'merge': bool(entry.get('merge'))})
    return extend, extends


def _normalize_pieces(r: dict, i: int, length: float, design: dict, shapes: list) -> list[dict]:
    """The rule's width classes, sorted by width, with a piece for the narrowest metal always first."""
    pieces = []
    for piece in r.get('pieces') or []:
        min_width = float(piece.get('min_width_um') or 0)
        piece_length = float(piece.get('length_um') or 0)
        if min_width < 0 or piece_length <= 0:
            raise MeshRuleError(f'Mesh rule {i + 1}: each subdivision needs a width and a positive mesh length.')
        stored = {'min_width_um': min_width, 'length_um': piece_length,
                  'length_edited': bool(piece.get('length_edited'))}
        if piece.get('feature_um'):
            stored['feature_um'] = piece['feature_um']
        pieces.append(stored)
    pieces.sort(key=lambda p: p['min_width_um'])
    if r.get('subdivide') and not pieces:
        # Subdividing is on but no pieces are given: make them.
        pieces = _auto_pieces(design, shapes)
    if pieces and pieces[0]['min_width_um'] != 0:
        pieces.insert(0, {'min_width_um': 0.0, 'length_um': length, 'length_edited': True})
    if len({p['min_width_um'] for p in pieces}) != len(pieces):
        raise MeshRuleError(f'Mesh rule {i + 1}: two subdivisions have the same width.')
    return pieces


def _band_before(r: dict, i: int) -> dict | None:
    """The band a rule had before it took another rule's (Match), to go back to, or None when absent or unreadable."""
    before = r.get('band_before')
    if not isinstance(before, dict):
        return None
    try:
        return {'band': bool(before.get('band')),
                'band_auto': normalize_band_auto(before.get('band_auto'), i),
                'band_steps': [{'width_um': float(st['width_um']), 'mesh_um': float(st['mesh_um']),
                                'mesh_edited': bool(st.get('mesh_edited', True))}
                               for st in before.get('band_steps') or []]}
    except (KeyError, TypeError, ValueError, MeshRuleError):
        return None


def _normalize_metal_rule(r: dict, i: int, name: str, shapes: list, length: float, design: dict,
                          names: set) -> dict:
    """The stored form of a metal rule. Claims its name in ``names`` once every field is checked."""
    band_um = float(r.get('band_um') if r.get('band_um') is not None else DEFAULT_BAND_UM)
    if r.get('band', True) and band_um <= 0 and not r.get('band_steps'):
        raise MeshRuleError(f'Mesh rule {i + 1}: the band width must be positive.')
    band_mesh = r.get('band_mesh_um')
    band_mesh = None if band_mesh in (None, '') else float(band_mesh)
    if band_mesh is not None and band_mesh <= 0 and not r.get('band_steps'):
        raise MeshRuleError(f'Mesh rule {i + 1}: the band mesh length must be positive.')
    # A length without a band_mesh_edited flag counts as the user's.
    band_mesh_edited = bool(r.get('band_mesh_edited', band_mesh is not None)) and band_mesh is not None
    band_auto = normalize_band_auto(r.get('band_auto'), i)
    # An automatic band's steps follow from its gradient (min to max over the divisions).
    if band_auto:
        steps = auto_band_steps(band_auto)
    else:
        steps = _normalize_steps(r, i, band_um, band_mesh, band_mesh_edited)
    extend, extends = _normalize_extends(r, i)
    band_um, band_mesh, band_mesh_edited = steps[-1]['to_um'], steps[0]['mesh_um'], steps[0]['mesh_edited']
    pieces = _normalize_pieces(r, i, length, design, shapes)
    cuts, overrides = _cuts_and_overrides(r, i)
    # The band inside the metal: automatic (a gradient) or divisions set by hand (default one strip).
    inner = _inner_band_fields(r, i, length)
    band_before = _band_before(r, i)
    band_matched = str(r['band_matched']) if band_before and r.get('band_matched') else None
    _claim_name(name, names)
    return {'kind': 'metal', 'id': str(r.get('id') or f'm{i + 1}'), 'name': name, 'shapes': shapes,
            'length_um': length,
            **inner,
            'band_before': band_before, 'band_matched': band_matched,
            'length_edited': bool(r.get('length_edited')), 'feature_um': r.get('feature_um'),
            'band': bool(r.get('band', True)), 'band_um': band_um, 'band_mesh_um': band_mesh,
            'band_mesh_edited': band_mesh_edited, 'band_steps': steps, 'band_auto': band_auto,
            'band_extend_um': extend, 'band_extends': extends, 'band_joins': [],
            'label': r.get('label') or ', '.join(sorted({c for c, _ in shapes})),
            'ground_body': bool(r.get('ground_body')),
            'subdivide': bool(r.get('subdivide')) and bool(pieces), 'pieces': pieces,
            'cuts': cuts, 'overrides': overrides}


def _add_previews(design: dict, r: dict) -> None:
    """Add the viewer's previews of a stored rule, and the fields that follow the design (labels, joins)."""
    if r['kind'] == 'port':
        from backend.services import port_mesh

        r['band_preview'], r['pieces_preview'], r['band_steps_preview'] = [], [], []
        r['window_preview'] = port_mesh.window_preview(design, r)
        # Follows renames of the port or junction.
        info = port_mesh.describe(design, r)
        r['object_kind'], r['label'] = info['object_kind'], info['label']
        return
    if r['kind'] == 'gap':
        r['band_preview'], r['band_steps_preview'] = [], []
        r['gap_preview'] = gap_preview(design, r)
        r['pieces_preview'] = pieces_preview(design, r)  # the regions of its cut lines
        r['metal_band_preview'] = metal_band_preview(design, r)  # its band inside the gap
        return
    joins = joins_of_rule(design, r) if r['band'] else []
    if joins is not None:
        # Only the extensions of joins that are still there are kept, at the join's own position.
        r['band_extends'] = [{'at': j['at'], 'extend_um': j['extend_um'], 'merge': j['merge']}
                             for j in joins if j['own']]
    r['band_joins'] = joins or []
    r['band_steps_preview'] = band_steps_preview(design, r)
    r['band_preview'] = band_preview(design, r)
    r['pieces_preview'] = pieces_preview(design, r)
    r['metal_band_preview'] = metal_band_preview(design, r)


def normalize(rules: list[dict], design: dict) -> list[dict]:
    """Check the rules from the client and return their stored form with the viewer's previews.

    Parameters
    ----------
    rules : list of dict
        The rules as given, metal, gap and port alike.
    design : dict
        The design they apply to.

    Returns
    -------
    list of dict
        The stored rules in the same order, with defaults filled in, the band steps worked out and the previews
        attached. Band conflicts between rules are recorded by ``band_conflicts``.

    Raises
    ------
    MeshRuleError
        For a rule without objects, a non-positive length, an invalid field, or two rules with the same name.
    """
    stored, names = [], set()
    for i, r in enumerate(rules or []):
        shapes = [[str(c), str(e)] for c, e in r.get('shapes') or []]
        if not shapes:
            raise MeshRuleError(f'Mesh rule {i + 1} has no objects.')
        length = float(r.get('length_um') or 0)
        if length <= 0:
            raise MeshRuleError(f'Mesh rule {i + 1}: the mesh length must be positive.')
        name = str(r.get('name') or f'mesh{i + 1}')
        if r.get('kind') == 'port':
            from backend.services import port_mesh

            _claim_name(name, names)
            stored.append(port_mesh.normalize_rule(r, i, name, shapes, length))
        elif r.get('kind') == 'gap':
            _claim_name(name, names)
            stored.append(_normalize_gap_rule(r, i, name, shapes, length))
        else:
            stored.append(_normalize_metal_rule(r, i, name, shapes, length, design, names))
    for r in stored:
        _add_previews(design, r)
    band_conflicts(design, stored)
    return stored


def _band_spill(design: dict, rule: dict) -> tuple[float, list[str]]:
    """How far a rule's ground band spills past the ground into another cutout: (that area in design units, the
    components whose metal it reaches). The band grows from its own cutout into the ground around it; wider than that
    ground strip, it carries on into the next structure's cutout - a clash. (0.0, []) when it keeps to the ground."""
    inputs = _band_inputs(design, rule)
    if inputs is None or not rule.get('band'):
        return 0.0, []
    sel, ground, chip, others, per_unit = inputs
    if ground is None:
        return 0.0, []
    reach = unary_union(_design_band_rings(rule, inputs, band_steps_of(rule)))
    # its own cutout: all of the non-ground area around its metal (every pad in a shared cutout included)
    from shapely.geometry import box as _box

    free = (_box(*chip) if chip is not None else reach.envelope.buffer(1.0)).difference(ground)
    own = unary_union([p for p in getattr(free, 'geoms', [free]) if p.geom_type == 'Polygon' and p.intersects(sel)] + [sel])
    spill = reach.difference(own).difference(ground)
    spill = unary_union([p for p in getattr(spill, 'geoms', [spill]) if p.geom_type == 'Polygon' and p.area > 0])
    if spill.is_empty:
        return 0.0, []
    keys = {tuple(k) for k in rule['shapes']}
    from backend.services.geometry_export import geom_from_polygons

    hit = sorted({s['component'] for s in _metal_shapes(design)
                  if _key(s) not in keys and spill.intersects(geom_from_polygons(s['polygons']))})
    return spill.area, hit


def band_conflicts(design: dict, rules: list[dict]) -> None:
    """Each metal rule's `warnings`: where its bands clash with something - for the user to look into (the build still
    runs; where two bands share ground the finer mesh wins):

      - its ground band overlaps another rule's ground band;
      - its ground band is wider than the ground around its cutout and spills into another structure's cutout;
      - its band inside the metal is deeper than the metal allows (it reaches past the middle: strips cut short or
        empty);
      - its band inside the metal overlaps another rule's band inside the metal."""
    from backend.services.geometry_export import geom_from_polygons

    per_unit = um_per_unit(design)
    tiny = 1.0 / per_unit ** 2  # 1 um^2, in design units
    metal = [r for r in rules if r.get('kind') == 'metal']
    ground_bands, metal_bands = {}, {}
    for r in metal:
        r['warnings'] = []
        try:
            if r.get('band') and r.get('band_preview'):
                ground_bands[r['id']] = geom_from_polygons(r['band_preview'])
            if r.get('metal_band') and r.get('metal_band_preview'):
                metal_bands[r['id']] = unary_union([geom_from_polygons(p['polygons']) for p in r['metal_band_preview']
                                                    if p.get('polygons')])
        except Exception:  # noqa: BLE001 - a preview that does not read is no conflict to report
            continue

    def overlaps(own, others, what):
        for rid, g in own.items():
            r = next(x for x in metal if x['id'] == rid)
            for oid, h in others.items():
                if oid == rid:
                    continue
                area = g.intersection(h).area
                if area > tiny:
                    o = next(x for x in metal if x['id'] == oid)
                    r['warnings'].append(f"Its {what} overlaps the {what} of {o.get('label') or o['name']} "
                                         f"({area * per_unit ** 2:.0f} um2) - the finer mesh wins there.")

    overlaps(ground_bands, ground_bands, 'ground band')
    overlaps(metal_bands, metal_bands, 'band inside the metal')

    for r in metal:
        # the ground band spilling past the ground into another structure's cutout
        if r.get('band'):
            try:
                area, hit = _band_spill(design, r)
                if area > tiny:
                    into = ', '.join(hit) if hit else 'another cutout'
                    r['warnings'].append(f"Its ground band is wider than the ground around its cutout: it spills into "
                                         f"{'the cutout of ' + into if hit else into} ({area * per_unit ** 2:.0f} um2) - "
                                         'make it narrower.')
            except Exception:  # noqa: BLE001
                pass
        # the band inside the metal deeper than the metal
        if r.get('metal_band'):
            strips = r.get('metal_band_preview') or []
            try:
                empty = [k + 1 for k, p in enumerate(strips) if not p.get('polygons')
                         or geom_from_polygons(p['polygons']).area <= tiny]
                sel = _selection(design, r)
                steps = metal_band_steps_of(r)
                deep = sum(st['width_um'] for st in steps) / per_unit
                core = sel.buffer(-deep, join_style='mitre') if sel is not None else None
                if empty:
                    r['warnings'].append(f"Its band inside the metal is deeper than the metal: division(s) "
                                         f"{', '.join(map(str, empty))} are empty - make it shallower.")
                elif core is not None and core.is_empty:
                    r['warnings'].append('Its band inside the metal reaches past the middle of the metal: the innermost '
                                         'division is cut short and nothing is left at the rule length.')
            except Exception:  # noqa: BLE001
                pass


def in_region(rules: list[dict], design: dict) -> list[dict]:
    """The rules' previews on `design` - a simulation region, whose shapes are clipped to it - so the viewer shows
    what is meshed there, not the whole chip's gap or band: a gap or band remade there, the pieces and band steps
    clipped to its outline (each kept, so they keep their numbers in the Fine mesh list). A preview that cannot be
    remade keeps the whole chip's."""
    from backend.services.geometry_export import encode_polygons, geom_from_polygons
    from shapely.geometry import box

    clip = box(*design['bounds'])

    def clipped(entries):
        return [{**e, 'polygons': encode_polygons(geom_from_polygons(e['polygons']).intersection(clip))}
                if e.get('polygons') else e for e in entries or []]

    out = []
    for r in rules or []:
        if r.get('kind') == 'port':
            out.append(r)
            continue
        new = dict(r)
        try:
            if r.get('kind') == 'gap':
                new['gap_preview'] = gap_preview(design, r)
                new['pieces_preview'] = clipped(r.get('pieces_preview'))
                new['metal_band_preview'] = metal_band_preview(design, r)  # on the region, as the build meshes it
            else:
                new['band_preview'] = band_preview(design, r)
                new['band_steps_preview'] = clipped(r.get('band_steps_preview'))
                new['pieces_preview'] = clipped(r.get('pieces_preview'))
                # made again on the region: where the region cuts the metal is an edge of it there, as the build meshes it
                new['metal_band_preview'] = metal_band_preview(design, r)
        except Exception:  # noqa: BLE001 - never block the page over a preview
            new = r
        out.append(new)
    return out


def gap_preview(design: dict, rule: dict) -> list:
    """A gap rule's region in design units (encoded polygons), for the viewer."""
    from backend.services.geometry_export import encode_polygons

    try:
        regions = gap_region(design, rule['shapes'])
        return encode_polygons(unary_union(list(regions.values()))) if regions else []
    except Exception:
        return []


def _auto_pieces(design: dict, shapes: list) -> list[dict]:
    """The proposed subdivision (propose) of a rule's shapes."""
    keys = {tuple(k) for k in shapes}
    ids = [s['id'] for s in _metal_shapes(design) if _key(s) in keys]
    try:
        props = propose(design, ids) if ids else []
    except MeshRuleError:
        return []
    return props[0]['pieces'] if len(props) == 1 else []


def _selection(design: dict, rule: dict):
    """What a rule meshes, in design units: its metal - or, for a gap rule, the empty part of its gaps."""
    from backend.services.geometry_export import geom_from_polygons

    if rule.get('kind') == 'gap':
        regions = gap_region(design, rule['shapes'])
        return unary_union(list(regions.values())) if regions else None
    keys = {tuple(k) for k in rule['shapes']}
    geoms = [geom_from_polygons(s['polygons']) for s in _metal_shapes(design) if _key(s) in keys]
    return unary_union(geoms) if geoms else None


def pieces_preview(design: dict, rule: dict) -> list:
    """With subdivide or drawn cuts: every region the rule meshes, in design
    units - [{'polygons', 'mesh_um', 'k' (width class), 'at', 'overridden'}]
    for the viewer and the Fine mesh table. Empty otherwise."""
    from backend.services.geometry_export import encode_polygons

    if not rule.get('subdivide') and not rule.get('cuts'):
        return []
    sel = _selection(design, rule)
    if sel is None:
        return []
    per_unit = um_per_unit(design)
    # On a fine grid (1e-7 of the size): still valid once rounded for the viewer.
    x0, y0, x1, y1 = sel.bounds
    grid = 1e-7 * max(x1 - x0, y1 - y0, 1e-12)
    out = []
    for r in mesh_regions(rule, sel, per_um=1.0 / per_unit):
        g = shapely.make_valid(shapely.set_precision(r['geom'], grid))
        out.append({'polygons': encode_polygons(g), 'mesh_um': r['mesh_um'], 'k': r['k'],
                    'at': [round(r['at'][0], 9), round(r['at'][1], 9)], 'overridden': r['overridden'],
                    'override': r['override'], 'class_mesh_um': r['class_mesh_um'],
                    'area_um2': round(r['geom'].area * per_unit * per_unit, 1)})
    return out


def _band_inputs(design: dict, rule: dict):
    """What a rule's band is made from, in design units: (selection, ground, chip, other metal on the layers, um per
    design unit), or None without a selection."""
    from backend.services.geometry_export import geom_from_polygons

    keys = {tuple(k) for k in rule['shapes']}
    geoms = [geom_from_polygons(s['polygons']) for s in _metal_shapes(design) if _key(s) in keys]
    if not geoms:
        return None
    sel = unary_union(geoms)
    layers = {s['layer'] for s in _metal_shapes(design) if _key(s) in keys}
    ground = unary_union([geom_from_polygons(g['polygons']) for g in design.get('ground') or []
                          if g['layer'] in layers])
    chips = design.get('chips') or []
    chip = chips[0]['bounds'] if chips else design.get('bounds')
    other = [geom_from_polygons(s['polygons']) for s in _metal_shapes(design) if _key(s) not in keys and s['layer'] in layers]
    return sel, (None if ground.is_empty else ground), chip, (unary_union(other) if other else None), \
        um_per_unit(design)


def _extend_entries(rule: dict, per_unit: float):
    """The rule's per-join extensions as [(x, y, value, merge)] in design units (the value too, from um)."""
    return [(float(e['at'][0]), float(e['at'][1]), float(e['extend_um']) / per_unit, bool(e.get('merge')))
            for e in rule.get('band_extends') or []]


def _design_band_rings(rule: dict, inputs: tuple, steps: list[dict]) -> list:
    """The strips of a rule's ground band (_band_rings) in design units, from its _band_inputs and its steps."""
    sel, ground, chip, others, per_unit = inputs
    return _band_rings(sel, [st['width_um'] / per_unit for st in steps], ground, chip, others,
                       _extend_entries(rule, per_unit), float(rule.get('band_extend_um') or 0) / per_unit)


def joins_of_rule(design: dict, rule: dict) -> list[dict] | None:
    """The joins of a metal rule's selection with other metal, in design units, with the extension each has:
    [{'at': [x, y], 'line': [[x, y], [x, y]], 'extend_um', 'own' (the user set it), 'neighbors' (the components on
    the other side)}]; None when the selection is not in the design."""
    from shapely.geometry import LineString

    from backend.services.geometry_export import geom_from_polygons

    inputs = _band_inputs(design, rule)
    if inputs is None:
        return None
    sel, _, _, others, per_unit = inputs
    entries = _extend_entries(rule, per_unit)
    keys = {tuple(k) for k in rule['shapes']}
    layers = {s['layer'] for s in _metal_shapes(design) if _key(s) in keys}
    near = [(s['component'], geom_from_polygons(s['polygons'])) for s in _metal_shapes(design)
            if _key(s) not in keys and s['layer'] in layers]
    out = []
    for j in _joins(sel, others):
        value, own = _extension_for(j, entries, float(rule.get('band_extend_um') or 0) / per_unit)
        merge = _merged(j, entries)
        if merge:
            value = 0.0
        line = LineString(j['line'])
        tol = 1e-3 * max(j['length'], 1e-12)
        out.append({'at': [round(j['at'][0], 9), round(j['at'][1], 9)],
                    'line': [[round(v, 9) for v in pt] for pt in j['line']],
                    'extend_um': round(value * per_unit, 6), 'own': own, 'merge': merge,
                    'neighbors': sorted({c for c, g in near if g.distance(line) <= tol})})
    return out


def _band_rings_in_design(design: dict, rule: dict):
    """The rule's band strips in design units, each cut down to the ground inside it: [(step, geometry)], or []
    without a band / selection."""
    if not rule.get('band'):
        return []
    inputs = _band_inputs(design, rule)
    if inputs is None:
        return []
    ground = inputs[1]
    steps = band_steps_of(rule)
    try:
        rings = _design_band_rings(rule, inputs, steps)
        # Only the ground in them is refined - show those strips.
        return [(st, ring if ground is None else ring.intersection(ground)) for st, ring in zip(steps, rings)]
    except Exception:
        return []


def band_preview(design: dict, rule: dict) -> list:
    """The rule's ground band in design units (encoded polygons), all its strips together, so the viewer can show
    the region it refines. Empty without a band."""
    from backend.services.geometry_export import encode_polygons

    rings = _band_rings_in_design(design, rule)
    return encode_polygons(unary_union([g for _, g in rings])) if rings else []


def metal_band_steps_of(rule: dict) -> list[dict]:
    """The strips of a rule's band inside the metal, as normalize() leaves them (made again when they are not)."""
    if rule.get('metal_band_auto'):
        return auto_band_steps(rule['metal_band_auto'])
    steps = rule.get('metal_band_steps') or []
    if steps and all('mesh_um' in st and 'to_um' in st for st in steps):
        return steps
    return _normalize_steps({'band_steps': steps or [{'width_um': _default_metal_band_um(rule)}]}, 0, 0.0, None, False)


def _default_metal_band_um(rule: dict) -> float:
    """The first strip of a new band inside the metal: a quarter of the metal's width (the rule's feature), or of
    twice its mesh length."""
    feature = float(rule.get('feature_um') or 0) or 2 * float(rule.get('length_um') or 1)
    return round(max(MIN_LEN_UM, feature / 4), 3)


def _metal_band_rings(sel, widths: list[float], edges=None):
    """Strips along the inside of the metal `sel`, the edge's first: strip k is the metal between widths[0] + ... +
    widths[k-1] and widths[0] + ... + widths[k] in from its edge (mitered, corners stay square). With `edges` (the
    outline lines the band runs along, when some are left out: _band_edges) the distance is from those lines only
    and the band ends square where they end. Returns (strips, the core left inside them). Same units as `sel`; a
    strip wider than the metal takes what is there."""
    rings, d = [], 0.0
    if edges is None:
        inner = sel
        for w in widths:
            d += w
            nxt = sel.buffer(-d, join_style='mitre')
            rings.append(inner.difference(nxt))
            inner = nxt
        return rings, inner
    if edges.is_empty:
        return [sel.difference(sel) for _ in widths], sel
    reached = sel.difference(sel)
    for w in widths:
        d += w
        zone = sel.intersection(edges.buffer(d, cap_style='flat', join_style='mitre'))
        rings.append(zone.difference(reached))
        reached = reached.union(zone)
    return rings, sel.difference(reached)


def _band_edges(sel, exclude, tol: float):
    """The outline of `sel` the band runs along: every edge but the ones in `exclude` (segments, same units: an edge
    goes when at least half of it, or of the picked segment, lies on one), merged into lines. None when nothing is
    excluded (the whole outline)."""
    from shapely.geometry import LineString, MultiLineString
    from shapely.ops import linemerge

    if not exclude:
        return None
    picked = [LineString(e) for e in exclude if len(e) == 2 and LineString(e).length > 0]
    zones = [(p, p.buffer(tol, cap_style='flat')) for p in picked]
    keep = []
    for poly in getattr(sel, 'geoms', [sel]):
        if poly.geom_type != 'Polygon':
            continue
        for ring in [poly.exterior, *poly.interiors]:
            pts = list(ring.coords)
            for a, b in zip(pts, pts[1:]):
                seg = LineString([a, b])
                if seg.length == 0:
                    continue
                if any(seg.intersection(z).length > 0.5 * min(seg.length, p.length) for p, z in zones):
                    continue
                keep.append(seg)
    if not keep:
        return MultiLineString()
    return linemerge(keep)


def _region_band(rule: dict, region: dict, xf) -> list[dict] | None:
    """The band-inside-the-metal steps of one region (mesh_regions entry, `at` in the same units as its geometry via
    xf): its own (region_bands entry 'own'), none ('off'), else the rule's when it has one on. None: no band."""
    from shapely.geometry import Point

    for e in rule.get('region_bands') or []:
        if region['geom'].buffer(1e-12).contains(Point(xf(*e['at']))):
            if e.get('mode') == 'own':
                return auto_band_steps(e['metal_band_auto']) if e.get('metal_band_auto') else e.get('metal_band_steps') or None
            return None
    return metal_band_steps_of(rule) if rule.get('metal_band') else None


def _with_inner_bands(rule: dict, sel, regions: list[dict], per_um: float, xform=None) -> list[dict]:
    """The rule's regions (mesh_regions, units of `sel`, per_um of them per um) with the band inside the metal of each
    cut out of it: [{'geom', 'mesh_um', 'tag', 'owner' (None: the region's core; 'rule' or the region's index:
    whose band setting a strip is), 'k' (division), 'n' (region index), 'step'}]. A region keeps its core at its own
    length; its band runs along its cut cell's metal edges, less the ones left out, and along the cut lines picked."""
    from shapely.geometry import LineString, Point

    xf = xform or (lambda x, y: (x, y))
    exclude = [[xf(*p) for p in e] for e in rule.get('metal_band_exclude') or []]
    x0, y0, x1, y1 = sel.bounds
    tol = 1e-4 * max(x1 - x0, y1 - y0, 1e-12)
    # the cut lines get no band unless picked (metal_band_include): every other segment of them is left out too
    include = [LineString([xf(*p) for p in e]) for e in rule.get('metal_band_include') or []]
    for c in rule.get('cuts') or []:
        pts = [xf(*p) for p in c]
        for a, b in zip(pts, pts[1:]):
            seg = LineString([a, b])
            if seg.length > 0 and not any(seg.intersection(inc.buffer(tol, cap_style='flat')).length > 0.5 * min(seg.length, inc.length)
                                          for inc in include):
                exclude.append([a, b])
    # the cut cells: the metal split by the cut lines only (not by width classes) - a region's band runs along its cell's
    # outline, less the edges left out (the cut lines not picked among them)
    cells = [g for g in getattr(sel, 'geoms', [sel]) if g.geom_type == 'Polygon' and not g.is_empty]
    for c in rule.get('cuts') or []:
        if len(c) >= 2:
            line = LineString([xf(*p) for p in c])
            cells = [q for g in cells for q in (_split_by(g, line) if g.intersects(line) else [g])]
    own_at = [e for e in rule.get('region_bands') or [] if e.get('mode') == 'own']
    out, cache = [], {}
    for n, reg in enumerate(regions):
        steps = _region_band(rule, reg, xf)
        if not steps:
            out.append({'geom': reg['geom'], 'mesh_um': reg['mesh_um'], 'tag': reg['tag'], 'owner': None, 'k': None, 'n': n})
            continue
        at = reg['geom'].representative_point()
        ci = next((i for i, c in enumerate(cells) if c.buffer(tol).contains(at)), None)
        cell = cells[ci] if ci is not None else reg['geom']
        key = (ci, tuple(round(float(st['width_um']), 9) for st in steps))
        if key not in cache:
            edges = _band_edges(cell, exclude, tol) if exclude else None
            cache[key] = _metal_band_rings(cell, [w * per_um for w in key[1]], edges)
        rings, _core = cache[key]
        owner = n if any(reg['geom'].buffer(1e-12).contains(Point(xf(*e['at']))) for e in own_at) else 'rule'
        mine = [ring.intersection(reg['geom']) for ring in rings]
        core = reg['geom'].difference(unary_union(mine)) if mine else reg['geom']
        out.append({'geom': core, 'mesh_um': reg['mesh_um'], 'tag': reg['tag'], 'owner': None, 'k': None, 'n': n})
        for k, (st, g) in enumerate(zip(steps, mine)):
            out.append({'geom': g, 'mesh_um': float(st['mesh_um']), 'tag': f"{reg['tag']} edge{k + 1}", 'owner': owner,
                        'k': k, 'n': n, 'step': st})
    return out


def metal_band_preview(design: dict, rule: dict) -> list:
    """The strips of a rule's band inside the metal, the edge's first, for the viewer: [{'polygons', 'mesh_um',
    'from_um', 'to_um'}] in design units. Empty without one."""
    from backend.services.geometry_export import encode_polygons

    if not rule.get('metal_band') and not any(e.get('mode') == 'own' for e in rule.get('region_bands') or []):
        return []
    sel = _selection(design, rule)
    if sel is None:
        return []
    per_unit = um_per_unit(design)
    try:
        pieces = _with_inner_bands(rule, sel, mesh_regions(rule, sel, per_um=1.0 / per_unit), 1.0 / per_unit)
    except Exception:  # noqa: BLE001 - never block the page over a preview
        return []
    # one entry per (owner, division): a rule-wide band's division over every region that follows it, together
    groups: dict = {}
    for p in pieces:
        if p['owner'] is None:
            continue
        g = groups.setdefault((p['owner'], p['k']), {'geoms': [], 'step': p['step']})
        g['geoms'].append(p['geom'])
    out = []
    for (owner, k), g in sorted(groups.items(), key=lambda kv: (kv[0][0] != 'rule', kv[0][0] if kv[0][0] != 'rule' else -1, kv[0][1])):
        st = g['step']
        out.append({'polygons': encode_polygons(unary_union(g['geoms'])), 'mesh_um': st['mesh_um'], 'from_um': st['from_um'],
                    'to_um': st['to_um'], 'owner': owner, 'k': k})
    return out


def band_steps_preview(design: dict, rule: dict) -> list:
    """The strips of a rule's band one by one, nearest the structure first, for the viewer's gradient:
    [{'polygons', 'mesh_um', 'from_um', 'to_um'}]. Empty without a band."""
    from backend.services.geometry_export import encode_polygons

    return [{'polygons': encode_polygons(g), 'mesh_um': st['mesh_um'], 'from_um': st['from_um'], 'to_um': st['to_um']}
            for st, g in _band_rings_in_design(design, rule)]


def object_id(rule: dict) -> str:
    """What a rule's AEDT objects are named after: the components it is on (Q1, or Q1_feed - up to three), else the
    rule's own name (mesh1)."""
    comps = sorted({str(c) for c, _ in rule.get('shapes') or [] if c})
    return '_'.join(comps) if 0 < len(comps) <= 3 else str(rule.get('name') or 'mesh')


def _lvl(k, steps: int) -> int:
    """The level of a band's division k (0 = the edge's) among `steps`: 1, 2, ... when there are several, 0 for a
    single band (and for what no band covers: k None)."""
    return 0 if k is None or steps <= 1 else int(k) + 1


def plan(design: dict, parts: dict[int, list], is_ground: dict[int, list], scale: float,
         off=(0.0, 0.0), ground: dict | None = None, chip=None) -> tuple[dict, dict, dict, dict]:
    """For the GDS bodies (`parts`, um, per layer)::

      body_mesh {layer: [mesh_um or None per part]} - selections covering a
                whole (signal) body: a length mesh on that object;
      regions   {layer: [{'polygon', 'mesh_um'}]} - selections that are only
                part of a body (a launch pad joined to its CPW): imprinted on
                the body, the faces inside get the mesh;
      bands     {layer: [{'polygon', 'mesh_um'}]} - ground bands: the ground
                strip inside each rule's band (_band), split off the plane
                as its own object in AEDT and meshed whole. Overlapping bands
                are made disjoint, the finest mesh keeping the shared ground.

    A ground body is never meshed itself (that would be the whole plane);
    selected metal that is part of one goes with the bands (split off the
    plane, meshed whole).
    (A face length mesh on part of the plane is no good: AEDT grades the
    rest of the plane's face down to it - the whole plane gets fine, or the
    mesher fails.)

      gaps      {layer: [{'polygon', 'mesh_um', 'rule'}]} - gap rules (_gap_plan).

    Band and gap entries carry what AEDT names their objects: 'obj' (object_id), 'what' ('metal', 'ground' or 'gap')
    and 'lvl' (the band division: 1, 2, ... - 0 for a single band or what no band covers)."""
    from backend.services.gds_export import _um
    from backend.services.geometry_export import geom_from_polygons

    rules = design.get('mesh_rules') or []
    body_mesh = {layer: [None] * len(ps) for layer, ps in parts.items()}
    regions: dict[int, list[dict]] = {}
    bands: dict[int, list[dict]] = {}
    gaps = _gap_plan(design, [r for r in rules if r.get('kind') == 'gap'], parts, scale, off)
    rules = [r for r in rules if r.get('kind') not in ('gap', 'port')]
    if not rules:
        return body_mesh, regions, bands, gaps

    def place(layer, sel, classes, feature, obj):
        for k, part in enumerate(parts.get(layer) or []):
            if not part.intersects(sel):
                continue
            if is_ground[layer][k]:
                # Selected metal that is part of the ground body (a lambda/4
                # resonator shorted to the plane, the claw joined to it): cut
                # out of the plane like a band - its own ground object,
                # meshed whole (a face mesh on part of the plane is no good).
                for cls, length, tag, lvl in classes:
                    piece = part.intersection(cls)
                    for poly in getattr(piece, 'geoms', [piece]):
                        if poly.geom_type == 'Polygon' and poly.area > 0:
                            bands.setdefault(layer, []).append({'polygon': poly, 'mesh_um': length,
                                                                'feature_um': feature, 'rule': tag,
                                                                'metal': True, 'obj': obj, 'what': 'metal',
                                                                'lvl': lvl})
                continue
            for cls, length, tag, lvl in classes:
                piece = part.intersection(cls)
                if piece.is_empty:
                    continue
                if piece.area >= 0.98 * part.area:
                    cur = body_mesh[layer][k]
                    body_mesh[layer][k] = length if cur is None else min(cur, length)
                    continue
                for poly in getattr(piece, 'geoms', [piece]):
                    if poly.geom_type == 'Polygon' and poly.area > 0:
                        # Imprint tool: the piece, grown only where it meets
                        # the body's outline (so the imprint never shares an
                        # edge with it) - not across the boundary with the
                        # next piece, which then stays one exact edge.
                        tool = poly.union(poly.buffer(0.05, join_style='mitre').difference(part))
                        if tool.geom_type != 'Polygon':  # keep the part holding the piece
                            tool = max(getattr(tool, 'geoms', [tool]), key=lambda g: g.intersection(poly).area)
                        regions.setdefault(layer, []).append(
                            {'polygon': poly, 'tool': tool, 'mesh_um': length, 'rule': tag, 'obj': obj,
                             'what': 'metal', 'lvl': lvl})

    shapes = {}
    for s in _metal_shapes(design):
        shapes.setdefault(_key(s), []).append(s)
    for r in rules:
        by_layer: dict[int, list] = {}
        for c, e in r['shapes']:
            for s in shapes.get((c, e), []):
                by_layer.setdefault(s['layer'], []).append(_um(geom_from_polygons(s['polygons']), scale, off))
        for layer, geoms in by_layer.items():
            sel = unary_union(geoms)
            xf = _to_plan_um(scale, off)
            # each region at its length, with the strips of its band inside the metal (the rule's, its own or none)
            pieces = _with_inner_bands(r, sel, mesh_regions(r, sel, xform=xf), 1.0, xf)
            classes = [(x['geom'], x['mesh_um'], x['tag'], _piece_lvl(x)) for x in pieces]
            place(layer, sel, classes, r.get('feature_um'), object_id(r))
            if r['band']:
                # Not the selected metal itself (part of the ground body when it
                # is shorted to the plane - that gets its own length above).
                steps = band_steps_of(r)
                mine = {tuple(k) for k in r['shapes']}
                other = [_um(geom_from_polygons(s['polygons']), scale, off) for k, ss in shapes.items() if k not in mine
                         for s in ss if s['layer'] == layer]
                entries = [(float(e['at'][0]) * scale + off[0], float(e['at'][1]) * scale + off[1], float(e['extend_um']),
                            bool(e.get('merge'))) for e in r.get('band_extends') or []]  # design units -> um, where the plan works
                rings = _band_rings(sel, [st['width_um'] for st in steps], (ground or {}).get(layer), chip,
                                    unary_union(other) if other else None, entries, float(r.get('band_extend_um') or 0))
                for k, (st, ring) in enumerate(zip(steps, rings)):
                    for poly in getattr(ring, 'geoms', [ring]):  # disjoint selections: one strip each
                        if poly.geom_type == 'Polygon':
                            bands.setdefault(layer, []).append({
                                'polygon': poly, 'mesh_um': st['mesh_um'], 'feature_um': r.get('feature_um'),
                                'rule': r['name'], 'step': k, 'obj': object_id(r), 'what': 'ground',
                                'lvl': _lvl(k, len(steps))})
    return body_mesh, regions, _ground_strips(bands, parts, is_ground), gaps


def _to_plan_um(scale: float, off):
    """Design-unit points (cuts, overrides, band entries) -> um in the plan's coordinates."""
    return lambda x, y: (x * scale + off[0], y * scale + off[1])


def _piece_lvl(piece: dict) -> int:
    """A _with_inner_bands piece's level: its band division (1 at the edge, 2, ...), 0 for the rest of the metal / gap
    (no band there: the core inside the band, or a region without one)."""
    return 0 if piece.get('k') is None else int(piece['k']) + 1


def _gap_plan(design: dict, rules: list[dict], parts: dict, scale: float, off, min_area: float = 1e-2) -> dict:
    """Gap rules as {layer: [{'polygon', 'mesh_um', 'rule'}]} (um, GDS
    coordinates): the chosen gaps minus every metal body on the layer (as
    exported, junction wires included), disjoint - the finest mesh keeps
    what two rules share."""
    from backend.services.gds_export import _um

    if not rules:
        return {}
    raw: dict[int, list[dict]] = {}
    for r in rules:
        for layer, g in gap_region(design, r['shapes']).items():
            region = _um(g, scale, off)
            metal = unary_union(parts.get(layer) or [])
            if not metal.is_empty:
                region = region.difference(metal)
            if r.get('cuts') or r.get('metal_band') or any(e.get('mode') == 'own' for e in r.get('region_bands') or []):
                # split by its cut lines, each region at its own length (an override's, else the rule's), with the
                # strips of its band inside the gap along the gap's edges
                xf = _to_plan_um(scale, off)
                for piece in _with_inner_bands(r, region, mesh_regions(r, region, xform=xf), 1.0, xf):
                    raw.setdefault(layer, []).append({'polygon': piece['geom'], 'mesh_um': float(piece['mesh_um']),
                                                      'rule': piece['tag'], 'obj': object_id(r), 'what': 'gap',
                                                      'lvl': _piece_lvl(piece)})
                continue
            raw.setdefault(layer, []).append({'polygon': region, 'mesh_um': float(r['length_um']), 'rule': r['name'],
                                              'obj': object_id(r), 'what': 'gap', 'lvl': 0})
    out: dict[int, list[dict]] = {}
    for layer, entries in raw.items():
        taken = None
        for e in sorted(entries, key=lambda e: e['mesh_um']):
            g = e['polygon'] if taken is None else e['polygon'].difference(taken)
            taken = e['polygon'] if taken is None else taken.union(e['polygon'])
            for poly in getattr(g, 'geoms', [g]):
                if poly.geom_type == 'Polygon' and poly.area > min_area:
                    out.setdefault(layer, []).append({**e, 'polygon': poly})
    return out


def _ground_strips(bands: dict, parts: dict, is_ground: dict, min_area: float = 1e-2) -> dict:
    """Each band cut down to the ground-plane metal inside it, finest mesh
    first, every strip minus the ones already taken."""
    out: dict[int, list[dict]] = {}
    for layer, entries in bands.items():
        plane = unary_union([p for p, g in zip(parts.get(layer) or [], is_ground.get(layer) or []) if g])
        if plane.is_empty:
            continue
        taken = None
        for e in sorted(entries, key=lambda e: e['mesh_um']):
            strip = e['polygon'].intersection(plane)
            if taken is not None:
                strip = strip.difference(taken)
            taken = strip if taken is None else taken.union(strip)
            for poly in getattr(strip, 'geoms', [strip]):
                if poly.geom_type == 'Polygon' and poly.area > min_area:
                    out.setdefault(layer, []).append({**e, 'polygon': poly})
    return out
