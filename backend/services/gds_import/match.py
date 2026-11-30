"""Recognize a piece of a GDS file as a component of a design tool's library, by building candidates and comparing.

This runs inside an engine host process (engine_host.py), next to the engine whose library it searches, because it
builds components over and over. ``Matcher(engine)`` needs only the engine's ``library()`` and ``build(doc)``, so it
works the same for Qiskit Metal, gdswell and gdsfactory.

For a target, the roles of one piece of the source (see roles.py):

1. Rank. Every library component is built with its default parameters and compared with the target as a coarse picture
   after scaling both to the same box, in the eight orientations (raster.py). That ranks components by form, whatever
   their parameters are.
2. Pose. For the best few, the component is built in each orientation the tool can place it in and the best one is
   kept.
3. Fit. Numeric parameters are adjusted to minimize the XOR of the target and the component: first all lengths
   together, then by several local searches. They are then snapped to round values when that costs nothing.
4. Accept. A fit is exact when the XOR has no piece wider than the tolerance. Otherwise it is approximate, and the
   caller decides whether that is good enough.

The result is the document entry (component, parameters, pose) plus where the component's ports ended up.
"""
from __future__ import annotations

import json
import math
import re
import time
from typing import Any

import klayout.db as db
import numpy as np

from backend.services.gds_import import compare, raster
from backend.services.gds_import.regionio import tol_nm_of, unit_um
from backend.services.gds_import.roles import bbox_nm, design_roles, total_area

PROBE_ID = 'X'  # instance id of the one component in a probe build
NUMBER_UNIT = re.compile(r'^\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*([A-Za-z%]*)\s*$')
LENGTH_UNITS = ('um', 'mm', 'nm', 'm', 'cm')
NOT_A_LENGTH = ('angle', 'ratio', 'fraction', 'rotation', 'orientation', 'npoints', 'index', 'count', 'num', 'phase')
SKIP_COMPONENTS = ('test_chip', 'chip_edge', 'imported_polygons', 'ImportedPolygons')
TOP_RANKED = 6  # how many of the best-ranked components are fitted
MAX_SIZE_UM = 8000.0  # a component larger than this at its defaults is not a candidate
HOPELESS = 0.35  # a cost still above this after the first round of fitting rules the component out
MIN_RANK_SCORE = 0.25  # ranked components below this similarity are not fitted
HINT_BONUS = 0.15  # rank bonus when the cell name contains the component's name
EXTRA_ROLE_PENALTY = 0.05  # rank penalty when the component draws a role the target does not have
BOX_WEIGHT = 0.25  # weight of the bounding-box size error in the fit cost
NO_BUILD_COST = 10.0  # the cost of a candidate that could not be built
MAX_RENDER_CACHE = 20000  # builds kept per matcher before the cache is cleared


def _number_text(v: float) -> str:
    """A number as short text, to 1e-6: 80.0 -> '80', -0.0 -> '0'."""
    text = f'{v:.6f}'.rstrip('0').rstrip('.')
    return text if text not in ('', '-', '-0') else '0'


class Slot:
    """One number the fit may change: a plain number, one half of a pair, or the number in '80um'.

    Parameters
    ----------
    name : str
        The library parameter it belongs to.
    index : int or None
        Which half of a pair, else None.
    kind : str
        The parameter's type: 'pair', 'number', 'integer' or 'string'.
    unit : str
        The unit of a string parameter such as '80um', else ''.
    value : float
        The current value. ``base`` keeps the default it started from.
    length : bool
        Whether it is a length, scaled with the others in the first fitting step.
    """

    def __init__(self, name: str, index: int | None, kind: str, unit: str, value: float, length: bool):
        self.name, self.index, self.kind, self.unit, self.value, self.length = name, index, kind, unit, value, length
        self.base = value


def slots_of(entry: dict) -> list[Slot]:
    """The numbers of a library entry's parameters that the fit may change, starting at their defaults."""
    slots = []
    for p in entry.get('params', []):
        name, kind, default = p['name'], p['type'], p.get('default')
        is_length = not any(word in name.lower() for word in NOT_A_LENGTH)
        if kind == 'pair' and isinstance(default, (list, tuple)) and len(default) == 2:
            slots += [Slot(name, i, kind, '', float(default[i]), is_length) for i in (0, 1)]
        elif kind in ('number', 'integer') and isinstance(default, (int, float)) and not isinstance(default, bool):
            slots.append(Slot(name, None, kind, '', float(default), is_length and kind == 'number'))
        elif kind == 'string' and isinstance(default, str):
            match = NUMBER_UNIT.match(default)
            if match and match.group(2) in LENGTH_UNITS:
                slots.append(Slot(name, None, kind, match.group(2), float(match.group(1)), is_length))
    return slots


def params_from(entry: dict, slots: list[Slot]) -> dict:
    """Parameter values for the current slot values, only those that differ from the defaults."""
    params: dict[str, Any] = {}
    defaults = {p['name']: p.get('default') for p in entry.get('params', [])}
    for s in slots:
        if s.value == s.base:
            continue
        if s.kind == 'pair':
            pair = params.setdefault(s.name, [float(v) for v in defaults[s.name]])
            pair[s.index] = round(float(s.value), 6)
        elif s.kind == 'integer':
            params[s.name] = int(round(float(s.value)))
        elif s.kind == 'number':
            params[s.name] = round(float(s.value), 6)
        else:
            params[s.name] = f'{_number_text(float(s.value))}{s.unit}'
    return params


def _features(roles: dict[str, db.Region]) -> dict[str, float]:
    """Smooth size measures of every role: square root of the area, perimeter, width and height (nm)."""
    features = {}
    for key, region in roles.items():
        box = region.bbox()
        features[f'{key}:area'] = region.area() ** 0.5
        features[f'{key}:perim'] = region.perimeter()
        features[f'{key}:w'] = box.width()
        features[f'{key}:h'] = box.height()
    return features


def _is_count(slot: Slot) -> bool:
    """Whether an integer slot looks like a count of fingers or turns, which the fit tries value by value."""
    if slot.kind != 'integer':
        return False
    if any(word in slot.name.lower() for word in ('point', 'segment', 'resolution')):
        return False
    return 1 <= slot.base <= 30


class Render:
    """One build of a component: its roles, its ports (mm, in the build's frame) and the box around the roles (in grid units (1 nm, or the file's finer unit))."""

    def __init__(self, roles: dict[str, db.Region], ports: list[dict]):
        self.roles = roles
        self.ports = ports
        self.box = bbox_nm(roles)


class Matcher:
    """Searches one engine's library for the component that reproduces a target, keeping every build it makes.

    Parameters
    ----------
    engine
        The layout engine; it needs ``library()`` and ``build(doc)``.
    tool : str
        The tool name, written into probe documents.
    tol_um : float
        Widest XOR piece, in micrometers, that still makes a fit exact.
    mirror : bool, optional
        Whether components may be mirrored. By default every tool but Qiskit Metal may.
    deadline_s : float
        Time budget of each fit, in seconds.
    """

    def __init__(self, engine, tool: str, tol_um: float = 0.02, mirror: bool | None = None, deadline_s: float = 15.0):
        self.engine, self.tool = engine, tool
        self.tol_nm = tol_nm_of(tol_um)
        self.mirror = tool != 'metal' if mirror is None else mirror
        self.deadline_s = deadline_s
        self._lib: dict[str, dict] | None = None
        self._renders: dict[str, Render | None] = {}
        self._defaults: dict[str, Render | None] = {}
        self._planes: dict[tuple, Any] = {}
        self._fits: dict[str, dict | None] = {}
        self.builds = 0

    # --- library and builds ---------------------------------------------------------------------------------------

    def library(self) -> dict[str, dict]:
        """The engine's library entries by name, leaving out chips, edges and imported polygons."""
        if self._lib is None:
            self._lib = {e['name']: e for e in self.engine.library()
                         if not any(word in e['name'] for word in SKIP_COMPONENTS)}
        return self._lib

    def render(self, component: str, params: dict, rotation: int = 0, mirror: bool = False) -> Render | None:
        """Build one component alone at the origin, or None when it cannot be built or draws nothing.

        Builds are cached by their arguments; the cache is cleared when it holds more than `MAX_RENDER_CACHE`.
        """
        key = json.dumps([component, params, rotation, mirror], sort_keys=True, default=str)
        if key in self._renders:
            return self._renders[key]
        doc = {'tool': self.tool, 'name': 'probe', 'chip': {'size_x': 20.0, 'size_y': 20.0},
               'instances': [{'id': PROBE_ID, 'component': component, 'params': params, 'x': 0.0, 'y': 0.0,
                              'rotation': rotation, 'mirror': mirror}], 'connections': []}
        self.builds += 1
        try:
            result = self.engine.build(doc)
        except Exception:  # noqa: BLE001 - a component that cannot be built is not a candidate
            result = None
        rendered = None
        if result and not result.get('errors'):
            roles = design_roles(result['design'])
            if roles:
                rendered = Render(roles, (result.get('instances', {}).get(PROBE_ID) or {}).get('ports', []))
        self._renders[key] = rendered
        if len(self._renders) > MAX_RENDER_CACHE:
            self._renders.clear()
        return rendered

    def default_render(self, component: str) -> Render | None:
        """The component at its default parameters, or None when it cannot be built or is too large to consider."""
        if component not in self._defaults:
            rendered = self.render(component, {})
            if rendered is not None and max(rendered.box.width(), rendered.box.height()) * unit_um() > MAX_SIZE_UM:
                rendered = None
            self._defaults[component] = rendered
        return self._defaults[component]

    # --- ranking --------------------------------------------------------------------------------------------------

    def _plane_stack(self, component: str, orient: int, keys: list[str], r: Render):
        """The coarse picture of a default build in one of the eight orientations, cached."""
        key = (component, orient, tuple(keys))
        if key not in self._planes:
            rotation, mirror = raster.ORIENTATIONS[orient]
            roles = raster.oriented(r.roles, rotation, mirror)
            self._planes[key] = raster.stack(roles, bbox_nm(roles), keys)
        return self._planes[key]

    def rank(self, target: dict[str, db.Region], hint: str | None = None) -> list[tuple[float, str]]:
        """Every library component as (similarity, name), most similar in form first.

        Parameters
        ----------
        target : dict of str to klayout.db.Region
            The roles to match.
        hint : str, optional
            A cell name; a component whose name it contains gets `HINT_BONUS`.
        """
        keys = sorted(target)
        target_box = bbox_nm(target)
        target_planes = raster.stack(target, target_box, keys)
        orients = range(8) if self.mirror else range(4)
        scored = []
        for name in self.library():
            rendered = self.default_render(name)
            if rendered is None:
                continue
            best = max(raster.similarity(target_planes, self._plane_stack(name, o, keys, rendered)) for o in orients)
            if hint and name.lower() in hint.lower():
                best += HINT_BONUS
            if set(rendered.roles) - set(target):
                best -= EXTRA_ROLE_PENALTY
            scored.append((best, name))
        return sorted(scored, reverse=True)

    # --- fitting --------------------------------------------------------------------------------------------------

    def _aligned(self, r: Render, target_box: db.Box, dx: int, dy: int) -> dict[str, db.Region]:
        """The build's roles moved so its box is centered on the target's, then by (dx, dy) grid units."""
        center, target_center = r.box.center(), target_box.center()
        shift = db.Vector(target_center.x - center.x + dx, target_center.y - center.y + dy)
        return {key: region.moved(shift) for key, region in r.roles.items()}

    def _cost(self, r: Render | None, target: dict, tbox: db.Box, dx: int = 0, dy: int = 0) -> float:
        """What the fit minimizes: the XOR score plus a weighted error of the box size."""
        if r is None:
            return NO_BUILD_COST
        built = self._aligned(r, tbox, dx, dy)
        size = max(tbox.width() + tbox.height(), 1)
        box_err = (abs(r.box.width() - tbox.width()) + abs(r.box.height() - tbox.height())) / size
        return compare.score(target, built) + BOX_WEIGHT * box_err

    def fit(self, target: dict[str, db.Region], component: str, max_evals: int = 250,
            started: float | None = None) -> dict | None:
        """Fit one component's parameters and pose to `target`.

        Parameters
        ----------
        target : dict of str to klayout.db.Region
            The roles to reproduce.
        component : str
            The library component to fit.
        max_evals : int
            The build budget of each search round.
        started : float, optional
            When the fit started (``time.time()``); with it, the fit stops after ``deadline_s``.

        Returns
        -------
        dict or None
            The component, its parameters (only those changed from the defaults), rotation, mirror, position (mm),
            ports moved with it, ``exact``, ``ratio`` (XOR over union), ``max_dev_um`` and ``evals``. None when the
            component cannot be built.

        Notes
        -----
        The search runs in three stages. All lengths are first scaled together, in the best pose, and every count
        (fingers, turns) is tried one value at a time with the lengths resized to fit. Then, in up to three rounds, a
        least-squares match of role sizes, Powell's method and a coordinate descent each try to lower the cost, and the
        counts are nudged by one. Finally the numbers and the placement are snapped to round values where that does
        not make the fit worse.
        """
        entry = self.library()[component]
        slots = slots_of(entry)
        tbox = bbox_nm(target)
        d0 = self.default_render(component)
        if d0 is None:
            return None

        def build_at(pose: tuple[int, bool], values: dict[Slot, float] | None = None) -> Render | None:
            for s in slots:
                s.value = (values or {}).get(s, s.base)
            return self.render(component, params_from(entry, slots), pose[0], pose[1])

        # Stage 1: the initial size, all lengths scaled together, in the best pose.
        poses = [(r, m) for r, m in raster.ORIENTATIONS if self.mirror or not m]
        length_slots = [s for s in slots if s.length]
        sx = tbox.width() / max(d0.box.width(), 1)
        sy = tbox.height() / max(d0.box.height(), 1)
        best = (10.0, poses[0], 1.0)
        for scale in dict.fromkeys([1.0, math.sqrt(sx * sy), sx, sy]) if length_slots else [1.0]:
            if scale <= 0:
                continue
            vals = {s: s.base * scale for s in length_slots}
            for pose in poses:
                c = self._cost(build_at(pose, vals), target, tbox)
                if c < best[0] - 1e-12:
                    best = (c, pose, scale)
        cost, pose, scale = best
        values = {s: s.base * scale for s in length_slots}
        for s in slots:
            values.setdefault(s, s.base)
        offs = [0, 0]
        # Counts (fingers, turns) change the structure, so descent cannot reach them: try each count, resizing to fit.
        for s in slots:
            if not _is_count(s):
                continue
            best_count = (cost, values[s])
            for count in range(1, 17):
                trial = {**values, s: float(count)}
                r = build_at(pose, trial)
                if r is None or not r.box.width() or not r.box.height():
                    continue
                k = math.sqrt(tbox.width() / r.box.width() * tbox.height() / r.box.height())
                trial = {**trial, **{t: t.base * scale * k for t in length_slots}}
                c = self._cost(build_at(pose, trial), target, tbox)
                if c < best_count[0] - 1e-9:
                    best_count = (c, float(count))
            if best_count[1] != values[s]:
                values[s] = best_count[1]
                k = 1.0
                r = build_at(pose, values)
                if r is not None and r.box.width() and r.box.height():
                    k = math.sqrt(tbox.width() / r.box.width() * tbox.height() / r.box.height())
                for t in length_slots:
                    values[t] = t.base * scale * k
                cost = best_count[0]

        def evaluate(vals, off) -> float:
            return self._cost(build_at(pose, vals), target, tbox, off[0], off[1])

        # Stage 2: local searches over the continuous numbers and the placement. The budget and evaluation counters
        # are one-element lists so the nested searches can update them.
        evals = [0]
        limit = [max_evals]
        cost = evaluate(values, offs)
        free = [s for s in slots if s.kind != 'integer']
        scale_of = {s: max(abs(values[s]), 1.0) for s in free}

        def over() -> bool:
            return evals[0] >= limit[0] or (started is not None and time.time() - started > self.deadline_s)

        def run_powell() -> None:
            nonlocal values, offs, cost
            from scipy.optimize import minimize

            per_um = 1.0 / unit_um()  # grid units per micrometer; the offset is searched in micrometers

            def unpack(x):
                v = dict(values)
                for i, s in enumerate(free):
                    v[s] = max(x[i], 0.0) * scale_of[s] if s.base >= 0 else x[i] * scale_of[s]
                return v, [int(round(x[len(free)] * per_um)), int(round(x[len(free) + 1] * per_um))]

            def f(x):
                if over():
                    return 10.0
                v, o = unpack(x)
                evals[0] += 1
                return evaluate(v, o)

            x0 = [values[s] / scale_of[s] for s in free] + [offs[0] / per_um, offs[1] / per_um]
            res = minimize(f, x0, method='Powell', options={'xtol': 1e-5, 'ftol': 1e-10, 'maxfev': max(limit[0] - evals[0], 10)})
            v, o = unpack(res.x)
            c = evaluate(v, o)
            if c < cost:
                values, offs, cost = v, o, c

        sensitive = {s for s in free if abs(evaluate({**values, s: values[s] * 1.1 + 0.5}, offs) - cost) > 1e-9}

        def coordinate_descent(budget: int) -> None:
            nonlocal values, offs, cost
            steps = {s: (1.0 if s.kind == 'integer' else max(abs(values[s]) * 0.15, 0.5)) for s in free}
            off_step = max(min(tbox.width(), tbox.height()) // 50, 2000)
            used = 0
            while used < budget and cost > 1e-7 and not over():
                improved = False
                for s in free:
                    for sign in (1, -1):
                        cand = dict(values)
                        cand[s] = max(values[s] + sign * steps[s], 0.0) if s.base >= 0 else values[s] + sign * steps[s]
                        c = evaluate(cand, offs)
                        used += 1
                        evals[0] += 1
                        if c < cost - 1e-10:
                            values, cost, improved = cand, c, True
                            break
                    else:
                        steps[s] = max(steps[s] / 2, unit_um())
                for axis in (0, 1):
                    for sign in (1, -1):
                        cand = list(offs)
                        cand[axis] += sign * off_step
                        c = evaluate(values, cand)
                        used += 1
                        evals[0] += 1
                        if c < cost - 1e-10:
                            offs, cost, improved = cand, c, True
                            break
                    else:
                        off_step = max(off_step // 2, 1)
                if not improved:
                    # A valley: two numbers that must change together, like a straight and a taper. Move them in pairs.
                    active = [s for s in free if s in sensitive][:6]
                    for i, a in enumerate(active):
                        for b in active[i + 1:]:
                            h = max(min(steps[a], steps[b]), unit_um())
                            for sa, sb in ((1, -1), (-1, 1), (1, 1), (-1, -1)):
                                cand = dict(values)
                                cand[a] = max(values[a] + sa * h, 0.0)
                                cand[b] = max(values[b] + sb * h, 0.0)
                                c = evaluate(cand, offs)
                                used += 1
                                evals[0] += 1
                                if c < cost - 1e-10:
                                    values, cost, improved = cand, c, True
                                    break
                            if improved:
                                break
                        if improved:
                            break
                if not improved and all(steps[s] <= unit_um() for s in free) and off_step <= 1:
                    break

        target_features = _features(target)

        def run_lsq() -> None:
            """Match sizes, areas and perimeters of every role by least squares.

            These measures are smooth where the XOR is not, so this follows valleys such as a straight that gets
            shorter as the taper next to it gets longer.
            """
            nonlocal values, cost
            from scipy.optimize import least_squares

            def state(x):
                return {**values, **{s: max(x[i], 0.0) * scale_of[s] for i, s in enumerate(free)}}

            def residual(x):
                evals[0] += 1
                r = build_at(pose, state(x))
                if r is None or over():
                    return np.full(len(target_features), 5.0)
                got = _features(r.roles)
                return np.array([(got.get(k, 0.0) - v) / max(v, 1.0) for k, v in target_features.items()]
                                + [got[k] / max(1.0, target_features.get(k, 1.0)) for k in got if k not in target_features])

            x0 = np.array([values[s] / scale_of[s] for s in free])
            if not len(free):
                return
            res = least_squares(residual, x0, bounds=(0.0, np.inf), diff_step=0.01, max_nfev=12)
            cand = state(res.x)
            c = evaluate(cand, offs)
            if c < cost:
                values, cost = cand, c

        ints = [s for s in slots if s.kind == 'integer']
        for _round in range(3):
            if cost > 1e-7 and not over():
                limit[0] = evals[0] + max_evals // 2
                run_lsq()
            # Powell's method and the coordinate descent run from the same start and the better result is kept: which
            # one gets out of a local minimum depends on the component.
            start = (values, offs, cost)
            limit[0] = evals[0] + max_evals // 2
            if cost > 1e-7:
                run_powell()
            a_state = (values, offs, cost)
            values, offs, cost = start
            limit[0] = evals[0] + max_evals // 2
            coordinate_descent(max_evals // 2)
            if a_state[2] < cost:
                values, offs, cost = a_state
            limit[0] = evals[0] + max_evals // 2
            if cost > 1e-7 and not over():
                run_powell()
            if _round == 0 and cost > HOPELESS and not ints:
                break  # fitted by every method and still far off: not this component
            moved = False
            for s in ints:  # counts (fingers, turns): keep one more or one less when the fit improves
                for delta in (1, -1):
                    if over():
                        break
                    cand = dict(values)
                    cand[s] = max(values[s] + delta, 0)
                    c = evaluate(cand, offs)
                    evals[0] += 1
                    if c < cost - 1e-9:
                        values, cost, moved = cand, c, True
                        break
            if not moved:
                break
        evals = evals[0]

        # Stage 3: snap the placement and the numbers to round values when the fit does not get worse. Everything is
        # snapped at once first, because one number off by a nanometer makes the rest look wrong.
        for digits in (0, 1, 2, 3):
            cand = {s: (round(values[s]) if s.kind == 'integer' else round(values[s], digits)) for s in slots}
            for o in ([0, 0], offs):
                c = evaluate(cand, o)
                if c <= cost + 1e-9:
                    values, offs, cost = cand, list(o), min(c, cost)
                    break
            else:
                continue
            break
        for s in slots:
            if s.kind == 'integer':
                continue
            for digits in (0, 1, 2, 3):
                rounded = round(values[s], digits)
                if rounded == values[s]:
                    break
                cand = dict(values)
                cand[s] = rounded
                c = evaluate(cand, offs)
                if c <= cost + 1e-9:
                    values, cost = cand, min(c, cost)
                    break

        for axis in (0, 1):  # once the sizes are round, the placement may settle on zero too
            if offs[axis]:
                cand = list(offs)
                cand[axis] = 0
                c = evaluate(values, cand)
                if c <= cost + 1e-9:
                    offs, cost = cand, min(c, cost)
        r = build_at(pose, values)
        if r is None:
            return None
        built = self._aligned(r, tbox, offs[0], offs[1])
        diff = compare.xor_roles(target, built)
        ratio = compare.score(target, built)
        exact = compare.within(diff, self.tol_nm)
        c, t = r.box.center(), tbox.center()
        shift = (t.x - c.x + offs[0], t.y - c.y + offs[1])  # nm
        x_mm, y_mm = round(shift[0] * unit_um() / 1000.0, 6), round(shift[1] * unit_um() / 1000.0, 6)
        params = params_from(entry, slots)
        return {
            'component': component, 'params': params, 'rotation': pose[0], 'mirror': pose[1], 'x': x_mm, 'y': y_mm,
            'ports': [{**p, 'x': round(p['x'] + x_mm, 7), 'y': round(p['y'] + y_mm, 7)} for p in r.ports],
            'exact': exact, 'ratio': round(ratio, 8), 'max_dev_um': round(
                max((compare.width_nm(d) for d in diff.values()), default=0) * unit_um(), 6),
            'evals': evals,
        }

    # --- the whole search -----------------------------------------------------------------------------------------

    def match(self, target: dict[str, db.Region], hint: str | None = None, accept_ratio: float | None = None,
              max_evals: int = 250) -> dict | None:
        """The best library match for `target`: an exact one when there is one, else the closest.

        Parameters
        ----------
        target : dict of str to klayout.db.Region
            The roles to reproduce.
        hint : str, optional
            A cell name that may name the component.
        accept_ratio : float, optional
            XOR over union area at which an approximate fit is accepted.
        max_evals : int
            The build budget of each fit.

        Returns
        -------
        dict or None
            The fit, as `fit` returns it, plus ``rank_score``. A fit that is neither exact nor within `accept_ratio`
            comes back with ``rejected: True``. None when nothing could be fitted.
        """
        if not target or total_area(target) <= 0:
            return None
        started = time.time()
        ranked = self.rank(target, hint)[:TOP_RANKED]
        best: dict | None = None
        for score, name in ranked:
            if score < MIN_RANK_SCORE:
                break
            fit = self.fit(target, name, max_evals=max_evals, started=time.time())
            if fit is None:
                continue
            fit['rank_score'] = round(score, 4)
            if best is None or (fit['exact'], -fit['ratio']) > (best['exact'], -best['ratio']):
                best = fit
            elif fit['exact'] and best['exact'] and fit['ratio'] <= best['ratio'] and len(name) < len(best['component']):
                best = fit  # the same geometry from a plainer component (TransmonPocket, not TransmonPocket6)
            # An exact fit ends the search unless a later candidate ranked almost the same.
            if best['exact'] and not any(abs(best["rank_score"] - sc) <= 0.02 and nm != best['component']
                                         for sc, nm in ranked[ranked.index((score, name)) + 1:]):
                break
            if time.time() - started > 3 * self.deadline_s:
                break
        if best is None:
            return None
        if best['exact'] or (accept_ratio is not None and best['ratio'] <= accept_ratio):
            return best
        return {**best, 'rejected': True}
