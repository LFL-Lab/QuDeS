"""GDS file to Design-tab document in a chosen tool, checked against the file.

The conversion runs these steps in order::

    deconstruct  (deconstruct.py) the file's layers and the pieces that could each be a component
    separate     (cpw_split.py) CPW traces cut free from the ground at their shorts and from pads where their gaps
                 end; each body of a piece that was cut becomes its own piece (on by default)
    recognize    (match.py, in the engine host) a library component, parameters and pose that reproduce a piece
    custom       a piece no component reproduces becomes an ``imported_polygons`` instance
    assemble     a layout document, every instance placed at its own position
    validate     build the document with the tool and compare it with the file (compare.py); an instance that does
                 not reproduce its piece is replaced by a custom one and the check is repeated

Nothing in the document depends on the match being right. Whatever is not recognized is carried as polygons, so the
rebuilt layout equals the file to within the tolerance, and the report says how much of it is library components.
"""
from __future__ import annotations

import json
import re
import time
from pathlib import Path
from typing import Callable

import klayout.db as db

from backend.services import gds_grid
from backend.services.gds_import import compare, cpw_split, deconstruct
from backend.services.gds_import import roles as rl
from backend.services.gds_import.regionio import pack, pack_roles, to_um, tol_nm_of, unit_um, using_unit
from backend.services.layout import document as docmod
from backend.services.layout import imported_polygons, manager

DEFAULT_TOL_UM = 0.02  # widest difference from the file that still counts as equivalent
APPROX_RATIO = 0.02  # XOR over union area accepted from a match in 'approximate' mode
MATCH_TIMEOUT_S = 150.0
MAX_REPAIR_ROUNDS = 2  # rounds of replacing mismatched instances with polygons
MIN_NECK_PIECE_UM2 = 50.0  # a part of a split piece smaller than this is not matched on its own
DEFAULT_THIN_UM = 12.0  # the widest a thin run may be when a piece is split at its necks
GROUP_LADDER_UM = (12.0, 40.0, 120.0)  # how far apart pieces may be and still belong to one component
MAX_GROUP_PIECES = 5
MAX_GROUP_TRIES = 12
MAX_GROUP_SIZE_UM = 3000.0
PRIMITIVES = {'rectangle', 'nxn', 'circle', 'ring', 'RectangleHollow', 'CircleRaster'}  # too plain to say what a piece is
CHIP_MIN_MARGIN_MM = 0.2  # the chip drawn around an imported file reaches at least this far past its geometry
CHIP_MARGIN_FRACTION = 0.1  # or this fraction of the geometry's larger size, when that is more
CUT_MARK_WIDTH_NM = 10  # width of the lines that mark where CPW traces were cut

Progress = Callable[[str, float], None]


class ConversionCanceled(RuntimeError):
    """The user canceled the conversion."""


def custom_name(tool: str) -> str:
    """The library name of the imported-polygons component in `tool`."""
    return imported_polygons.METAL_NAME if tool == 'metal' else imported_polygons.NAME


def custom_payload(roles: dict[str, db.Region], origin_nm: tuple[int, int]) -> str:
    """The ``shapes`` text of an imported_polygons instance: `roles` relative to `origin_nm`, in micrometers."""
    ox, oy = origin_nm
    shapes = []
    for key in sorted(roles):
        moved = roles[key].moved(-ox, -oy)
        polygons = to_um(pack(moved))
        if polygons:
            shapes.append({'role': key, 'polygons': polygons})
    return json.dumps({'shapes': shapes}, separators=(',', ':'))


def _identifier(text: str, used: set[str], fallback: str) -> str:
    """A unique instance id made from `text`, recorded in `used`: a Python name, never a reserved one."""
    base = re.sub(r'\W+', '_', text or '').strip('_') or fallback
    if base[0].isdigit():
        base = f'c_{base}'
    if base in docmod.RESERVED:
        base = f'{base}_1'
    name, n = base, 1
    while name in used:
        n += 1
        name = f'{base}_{n}'
    used.add(name)
    return name


def _without_helpers(roles: dict[str, db.Region]) -> dict[str, db.Region]:
    """The metal and cut-out roles (what sets the chip's extent), or all of them when there is only helper geometry."""
    return {k: v for k, v in roles.items() if not k.startswith('helper:')} or roles


def _chip_for(box: db.Box) -> dict:
    """A chip centered on the origin that holds `box` (nm) with a margin, as the document's ``chip`` (mm)."""
    half_x = max(abs(box.left), abs(box.right)) * unit_um() / 1000.0
    half_y = max(abs(box.bottom), abs(box.top)) * unit_um() / 1000.0
    margin = max(CHIP_MIN_MARGIN_MM, CHIP_MARGIN_FRACTION * 2 * max(half_x, half_y))
    return {'size_x': round(2 * half_x + 2 * margin, 3), 'size_y': round(2 * half_y + 2 * margin, 3)}


def _translated_key(roles: dict[str, db.Region]) -> str:
    """A key that is the same for two sets of roles that differ only by a translation."""
    box = rl.bbox_nm(roles)
    moved = {k: r.moved(-box.left, -box.bottom) for k, r in roles.items()}
    return json.dumps({k: sorted(map(json.dumps, pack(r))) for k, r in sorted(moved.items())})


def _cutout_bodies(parts: list[db.Region], res: 'cpw_split.Split') -> list[tuple[str, db.Region]]:
    """The cut-out parts of a negative file, grouped by the conductor they surround.

    The two gaps of a trace are one body, since they belong to the same line, and the pocket of a pad is another. A
    part goes with the non-ground metal body it shares the longest edge with, measured as the overlap of the part grown
    by 2 nm with that body. A part that touches none stays alone.
    """
    near = [b for b in res.bodies if b.kind != 'ground']
    groups: dict[str, db.Region] = {}
    for i, part in enumerate(parts):
        grown = part.sized(2)
        best, best_area = f'g{i + 1}', 0
        for b in near:
            if b.region.interacting(grown).is_empty():
                continue
            area = (grown & b.region).area()
            if area > best_area:
                best, best_area = b.id, area
        groups.setdefault(best, db.Region()).insert(part)
    return [(k, r.merged()) for k, r in groups.items()]


class Conversion:
    """One GDS file converted to a Design-tab document in one tool.

    Parameters
    ----------
    path : str
        The GDS file.
    tool : str
        'gdsfactory', 'gdswell' or 'metal'.
    top : str, optional
        The cell to import; by default the top cell.
    layer_map : dict, optional
        A ``classify_layer`` layer map.
    tol_um : float
        Widest difference from the file, in micrometers, that still counts as equivalent.
    mode : str
        'exact' keeps only exact library matches, 'approximate' also accepts close ones, 'polygons' matches nothing.
    name : str, optional
        The document name; by default the file's stem.
    recenter : bool or 'auto'
        Whether to move the geometry to the origin; 'auto' does so when it is far off center.
    progress : callable, optional
        ``progress(text, fraction)`` is called as the steps run.
    canceled : callable, optional
        Returns True when the user canceled; checked at every progress step.
    thin_um : float, optional
        The widest a thin run may be when a piece is split at its necks.
    cpw_split : bool
        Whether to cut CPW traces free from the ground and pads first.
    cpw_settings : dict, optional
        Settings of the CPW split, see cpw_split.Settings.

    Raises
    ------
    deconstruct.GdsImportError
        For an unsupported tool or mode.
    """

    def __init__(self, path: str, tool: str, *, top: str | None = None, layer_map: dict | None = None,
                 tol_um: float = DEFAULT_TOL_UM, mode: str = 'exact', name: str | None = None,
                 recenter: bool | str = 'auto', progress: Progress | None = None,
                 canceled: Callable[[], bool] | None = None, thin_um: float | None = None,
                 cpw_split: bool = True, cpw_settings: dict | None = None):
        if tool not in docmod.TOOLS or tool == 'devicelayout':
            raise deconstruct.GdsImportError(f'The GDS import supports gdsfactory, gdswell and Qiskit Metal, not {tool!r}.')
        if mode not in ('exact', 'approximate', 'polygons'):
            raise deconstruct.GdsImportError("mode must be 'exact', 'approximate' or 'polygons'")
        self.path, self.tool, self.top, self.layer_map = path, tool, top, layer_map or None
        self.tol_um, self.mode = tol_um, mode
        self.name = name or re.sub(r'\W+', '_', Path(path).stem).strip('_') or 'imported'
        self.recenter, self._progress, self._canceled = recenter, progress, canceled
        self.thin_um = thin_um
        self.cpw_split, self.cpw_settings = cpw_split, cpw_settings
        self.offset_nm = (0, 0)

    # ---- plumbing --------------------------------------------------------------------------------------------------

    def _say(self, text: str, fraction: float) -> None:
        """Report progress, and stop with ConversionCanceled when the user canceled."""
        if self._canceled and self._canceled():
            raise ConversionCanceled('Canceled')
        if self._progress:
            self._progress(text, fraction)

    def _match(self, roles: dict[str, db.Region], hint: str | None) -> dict | None:
        """Ask the tool's engine host for the library match of `roles`; None when the host fails."""
        args = {'roles': pack_roles(roles), 'hint': hint, 'tol_um': self.tol_um,
                'accept_ratio': APPROX_RATIO if self.mode == 'approximate' else None, 'unit_um': unit_um()}
        try:
            return manager._call(self.tool, 'import_match', args, timeout=MATCH_TIMEOUT_S)  # noqa: SLF001
        except manager.LayoutError:
            return None

    # ---- steps -----------------------------------------------------------------------------------------------------

    def _recenter(self, pieces: list[dict], total: dict[str, db.Region]) -> None:
        """Move the pieces and the whole file to the origin, to the nearest micrometer, as `recenter` asks."""
        box = rl.bbox_nm(_without_helpers(total))
        if box.empty():
            return
        c = box.center()
        far = max(abs(c.x), abs(c.y)) > 0.1 * max(box.width(), box.height(), 1)
        if self.recenter is True or (self.recenter == 'auto' and far):
            per_um = 1.0 / unit_um()
            self.offset_nm = (-(round(c.x / per_um) * round(per_um)), -(round(c.y / per_um) * round(per_um)))
        if self.offset_nm != (0, 0):
            v = db.Vector(*self.offset_nm)
            for p in pieces:
                p['roles'] = {k: r.moved(v) for k, r in p['roles'].items()}
            for k in list(total):
                total[k] = total[k].moved(v)

    def _library_match(self, roles: dict[str, db.Region], hint: str | None, cache: dict) -> dict | None:
        """The library match of `roles`, placed where they are, or None when nothing reproduces them.

        The same shape elsewhere is matched once. The cache keeps each match with the corner it was found at, and a
        later piece of that shape gets it moved by the difference.
        """
        box = rl.bbox_nm(roles)
        key = _translated_key(roles)
        if key not in cache:
            cache[key] = (self._match(roles, hint), (box.left, box.bottom))
        result, (bl, bb) = cache[key]
        if result is None or result.get('rejected'):
            return None
        dx, dy = (box.left - bl) * unit_um() / 1000.0, (box.bottom - bb) * unit_um() / 1000.0
        return {**result, 'x': round(result['x'] + dx, 6), 'y': round(result['y'] + dy, 6),
                'ports': [{**p, 'x': round(p['x'] + dx, 7), 'y': round(p['y'] + dy, 7)} for p in result['ports']]}

    def _recognize(self, piece: dict, cache: dict) -> list[dict]:
        """Instance specs for one piece: library components where they reproduce it, polygons for the rest."""
        roles = piece['roles']
        if self.mode != 'polygons':
            moved = self._library_match(roles, piece.get('hint'), cache)
            if moved is not None:
                return [{'kind': 'library', 'piece': piece, 'roles': roles, 'match': moved}]
            if piece['kind'] == 'shapes' or rl.total_area(roles) > 0:
                subs = self._necks(piece, cache)
                if subs is not None:
                    return subs
        return [self._custom_spec(piece, roles)]

    def _merge_neighbors(self, specs: list[dict]) -> list[dict]:
        """Try nearby weak pieces together as one component.

        Pieces that sit close together may be one component whose parts do not touch, such as a transmon's two pads.
        Pieces carried as polygons or matched only to a primitive are grouped by distance, for each distance in
        `GROUP_LADDER_UM`, and each group is matched as a whole.
        """
        if self.mode == 'polygons':
            return specs
        tries = 0

        def weak(sp: dict) -> bool:
            return sp['kind'] == 'custom' or sp['match']['component'] in PRIMITIVES

        for gap in GROUP_LADDER_UM:
            idx = [i for i, sp in enumerate(specs) if weak(sp)]
            if len(idx) < 2:
                break
            grown = {i: db.Region() for i in idx}
            for i in idx:
                for r in specs[i]['roles'].values():
                    grown[i].insert(r)
                grown[i] = grown[i].merged().sized(int(gap / unit_um() / 2))
            # Union-find over the weak pieces whose grown outlines touch.
            parent = {i: i for i in idx}

            def find(a):
                while parent[a] != a:
                    parent[a] = parent[parent[a]]
                    a = parent[a]
                return a

            for a_pos, a in enumerate(idx):
                for b in idx[a_pos + 1:]:
                    if not (grown[a] & grown[b]).is_empty():
                        parent[find(a)] = find(b)
            groups: dict[int, list[int]] = {}
            for i in idx:
                groups.setdefault(find(i), []).append(i)
            replaced: dict[int, dict | None] = {}
            for members in groups.values():
                if not 2 <= len(members) <= MAX_GROUP_PIECES or tries >= MAX_GROUP_TRIES:
                    continue
                roles: dict[str, db.Region] = {}
                for i in members:
                    for k, r in specs[i]['roles'].items():
                        roles.setdefault(k, db.Region()).insert(r)
                roles = {k: r.merged() for k, r in roles.items()}
                box = rl.bbox_nm(roles)
                if max(box.width(), box.height()) * unit_um() > MAX_GROUP_SIZE_UM:
                    continue
                tries += 1
                self._say(f'Trying {len(members)} nearby pieces as one component', 0.66)
                result = self._match(roles, None)
                if result is None or result.get('rejected') or result['component'] in PRIMITIVES:
                    continue
                piece = {'id': specs[members[0]]['piece']['id'] + 'g', 'name': specs[members[0]]['piece']['name'],
                         'hint': None, 'kind': 'group', 'roles': roles}
                replaced[members[0]] = {'kind': 'library', 'piece': piece, 'roles': roles, 'match': result}
                for i in members[1:]:
                    replaced[i] = None
            if replaced:
                specs = [replaced[i] if i in replaced else sp for i, sp in enumerate(specs) if replaced.get(i, 1) is not None]
        return specs

    def _custom_spec(self, piece: dict, roles: dict[str, db.Region]) -> dict:
        """The spec of an instance that carries `roles` as polygons."""
        return {'kind': 'custom', 'piece': piece, 'roles': roles}

    def _necks(self, piece: dict, cache: dict) -> list[dict] | None:
        """Split a piece into wide bodies and thin runs and recognize those, when that gets some of it recognized."""
        thin = self.thin_um or DEFAULT_THIN_UM
        parts = deconstruct.split_necks(piece['roles'], int(round(thin / unit_um())))
        if len(parts) < 2:
            return None
        specs, found = [], False
        for i, roles in enumerate(parts, 1):
            if rl.total_area(roles) < MIN_NECK_PIECE_UM2:
                specs.append(self._custom_spec(piece, roles))
                continue
            sub = {'id': f"{piece['id']}.{i}", 'name': piece['name'], 'hint': piece.get('hint'), 'kind': 'neck', 'roles': roles,
                   'cpw_body': piece.get('cpw_body')}
            moved = self._library_match(roles, sub['hint'], cache)
            if moved is not None:
                specs.append({'kind': 'library', 'piece': sub, 'roles': roles, 'match': moved})
                found = True
            else:
                specs.append(self._custom_spec(sub, roles))
        return specs if found else None

    def _separate_cpw(self, pieces: list[dict], total: dict[str, db.Region]) -> tuple[list[dict], dict]:
        """Cut CPW traces free (cpw_split.py) and give every body of a piece that was cut its own piece.

        Notes
        -----
        Every metal and cut-out role of the whole file is split at once, with the chip outline taken as the box around
        the file's metal and cut-outs. A gap is the absence of metal, so the conductor beyond it must be known even
        when it is another piece, such as a feedline island beside a resonator.

        A piece in which nothing was cut is left as it is. In a piece that was cut, each metal body becomes a piece. A
        cut-out role is split only at pad ends, with the cut extended across the gaps; at a short the gaps end anyway.
        Helper geometry (junctions, airbridges) and roles that were not split go with the one body they touch. When
        they touch several bodies or none, they go into one piece of their own, so an airbridge over a trace does not
        join the trace back to the ground.
        """
        t0 = time.time()
        settings = cpw_split.Settings.from_dict(self.cpw_settings)
        outline = rl.bbox_nm(_without_helpers(total))
        report: dict = {'settings': settings.to_dict(), 'layers': []}
        parts_of: dict[str, list[tuple[str, db.Region]]] = {}  # role -> [(body id, region)] for the roles that were cut
        marks = db.Region()  # every cut line as a thin band: a piece is remade only when one crosses it
        for key in sorted(total):
            role = rl.role_of_key(key)
            if role == 'helper' or total[key].is_empty():
                continue
            res = cpw_split.split(total[key], outline, settings, negative=(role == 'cut'))
            if not res.cuts:
                continue
            if role == 'metal':
                lines = [c.points for c in res.cuts]
                parts_of[key] = [(b.id, b.region) for b in res.bodies]
            else:
                lines = [cpw_split.across_gaps(res, c) for c in res.cuts if c.kind == 'pad']
                if lines:
                    parts_of[key] = _cutout_bodies(cpw_split.cut_region(total[key], lines), res)
            for line in lines:
                marks.insert(db.Path([db.Point(x, y) for x, y in line], CUT_MARK_WIDTH_NM).polygon())
            report['layers'].append({'role': key, 'negative': role == 'cut', **res.to_dict()})
        report['seconds'] = round(time.time() - t0, 2)
        if not parts_of:
            return pieces, report
        out: list[dict] = []
        for piece in pieces:
            cut = piece['kind'] == 'shapes' and any(
                k in parts_of and not r.interacting(marks).is_empty() for k, r in piece['roles'].items())
            out += self._pieces_of_bodies(piece, parts_of) if cut else [piece]
        return out, report

    @staticmethod
    def _pieces_of_bodies(piece: dict, parts_of: dict[str, list[tuple[str, db.Region]]]) -> list[dict]:
        """The pieces of one piece that was cut: one per body it holds, plus one for what joins several bodies."""
        subs: list[dict] = []
        for key, region in piece['roles'].items():
            for bid, body in parts_of.get(key, []):
                if region.interacting(body).is_empty():
                    continue
                mine = (region & body).merged()
                if mine.area() > 0:
                    subs.append({'roles': {key: mine}, 'body': f'{key}:{bid}', 'bid': bid})
        loose: dict[str, db.Region] = {}
        for key, region in piece['roles'].items():
            if key in parts_of:
                continue
            touched: dict[db.Polygon, set[int]] = {poly: set() for poly in region.each()}
            for i, sub in enumerate(subs):  # one query per body, not per polygon: there can be hundreds of airbridges
                for r in sub['roles'].values():
                    for poly in region.interacting(r).each():
                        touched.setdefault(poly, set()).add(i)
            for poly, hits in touched.items():
                if len(hits) == 1:
                    roles = subs[next(iter(hits))]['roles']
                    roles[key] = (roles[key] + db.Region(poly)).merged() if key in roles else db.Region(poly)
                else:
                    loose.setdefault(key, db.Region()).insert(poly)
        out = [{'id': f"{piece['id']}.{sub['bid']}", 'name': f"{piece['name']}_{sub['bid']}", 'hint': piece.get('hint'),
                'kind': 'shapes', 'roles': sub['roles'], 'cpw_body': sub['body']} for sub in subs]
        if loose:
            out.append({'id': f"{piece['id']}.j", 'name': f"{piece['name']}_bridging", 'hint': None, 'kind': 'shapes',
                        'roles': {k: r.merged() for k, r in loose.items()}, 'cpw_body': None})
        return out

    @staticmethod
    def _split_report(split: dict | None, by_id: dict) -> dict:
        """What the CPW split did, for the import report.

        The report lists the cuts, segments and bodies found per role, in the document's frame in micrometers, and for
        each cut the instances on either side of it.
        """
        if split is None:
            return {'enabled': False}
        inst_of: dict[str, list[str]] = {}
        for iid, spec in by_id.items():
            body = spec['piece'].get('cpw_body')
            if body:
                inst_of.setdefault(body, []).append(iid)
        cuts, segments, bodies, traces = [], [], [], set()
        for layer in split['layers']:
            role = layer['role']
            for c in layer['cuts']:
                cuts.append({**c, 'role': role, 'trace_instances': inst_of.get(f"{role}:{c['trace']}", []),
                             'other_instances': inst_of.get(f"{role}:{c['other']}", [])})
                traces.add((role, c['trace']))
            segments += [{**s, 'role': role} for s in layer['segments']]
            bodies += [{**b, 'role': role} for b in layer['bodies']]
        return {'enabled': True, 'settings': split['settings'], 'seconds': split['seconds'], 'traces_cut': len(traces),
                'cuts': cuts, 'segments': segments, 'bodies': bodies}

    def _instance(self, spec: dict, iid: str) -> dict:
        """The document instance of a spec: the matched component, or polygons centered on their own box."""
        if spec['kind'] == 'library':
            m = spec['match']
            return {'id': iid, 'component': m['component'], 'params': m['params'], 'x': m['x'], 'y': m['y'],
                    'rotation': m['rotation'], 'mirror': m['mirror']}
        box = rl.bbox_nm(spec['roles'])
        c = box.center()
        origin = (c.x, c.y)
        return {'id': iid, 'component': custom_name(self.tool),
                'params': {'shapes': custom_payload(spec['roles'], origin)},
                'x': round(c.x * unit_um() / 1000.0, 7), 'y': round(c.y * unit_um() / 1000.0, 7), 'rotation': 0,
                'mirror': False}

    def _assemble(self, specs: list[dict], chip: dict) -> tuple[dict, dict[str, dict]]:
        """The layout document of the specs, and the spec of each instance by its id."""
        used: set[str] = set()
        instances, by_id = [], {}
        for spec in specs:
            base = spec['match']['component'] if spec['kind'] == 'library' else (spec['piece'].get('hint') or 'shape')
            iid = _identifier(base, used, 'part')
            inst = self._instance(spec, iid)
            instances.append(inst)
            by_id[iid] = spec
        doc = {'tool': self.tool, 'name': re.sub(r'\W', '_', self.name), 'chip': chip, 'instances': instances,
               'connections': []}
        # A file finer than 1 nm keeps its unit as the design's GDS grid, through the build, the export and Simulate.
        grid = gds_grid.setting([unit_um()])
        if grid:
            doc[gds_grid.KEY] = grid
        return doc, by_id

    # ---- the whole thing -------------------------------------------------------------------------------------------

    def run(self) -> dict:
        """Convert the file.

        Returns
        -------
        dict
            ``doc`` (the normalized document), ``validation`` (compare.report of the rebuilt layout), ``source``
            (deconstruct.analyze), ``offset_um``, ``instances`` (one summary row each), ``seconds``, ``mode`` and
            ``cpw_split`` (what the split did).

        Raises
        ------
        deconstruct.GdsImportError
            When the file cannot be read or has nothing to import.
        ConversionCanceled
            When the user cancels.
        """
        src = deconstruct.open_source(self.path, self.top)
        with using_unit(src.unit_um):
            return self._convert(src)

    def _convert(self, src: deconstruct.Source) -> dict:
        """`run` after the file is read, on the file's grid."""
        t0 = time.time()
        self._say('Reading the GDS file', 0.02)
        info = deconstruct.analyze(src, self.layer_map)
        pieces = deconstruct.pieces(src, self.layer_map)
        total = rl.source_roles(src.layout, src.cell, self.layer_map)
        if not total:
            raise deconstruct.GdsImportError('The file has no geometry on layers that can be imported.')
        self._recenter(pieces, total)
        chip = _chip_for(rl.bbox_nm(_without_helpers(total)))
        split = None
        if self.cpw_split:
            self._say('Separating CPW traces from the ground and from pads', 0.04)
            pieces, split = self._separate_cpw(pieces, total)

        cache: dict = {}
        specs: list[dict] = []
        for i, piece in enumerate(pieces, 1):
            self._say(f'Recognizing component {i} of {len(pieces)} ({piece["name"]})', 0.05 + 0.6 * (i - 1) / max(len(pieces), 1))
            specs += self._recognize(piece, cache)

        specs = self._merge_neighbors(specs)

        self._say('Building the design', 0.7)
        doc, by_id = self._assemble(specs, chip)
        built, comparison = self._validate(doc, by_id, total)
        rounds = 0
        while not comparison['equivalent'] and rounds < MAX_REPAIR_ROUNDS:
            rounds += 1
            self._say(f'Replacing instances that do not match with polygons (round {rounds})', 0.8)
            bad = self._off_instances(built, by_id, comparison)
            if not bad:
                break
            for iid in bad:
                spec = by_id[iid]
                if spec['kind'] == 'library':
                    by_id[iid] = self._custom_spec(spec['piece'], spec['roles'])
            doc = {**doc, 'instances': [self._instance(by_id[i['id']], i['id']) for i in doc['instances']]}
            built, comparison = self._validate(doc, by_id, total)
        doc = docmod.normalize(doc)
        return {
            'doc': doc, 'validation': comparison, 'source': info, 'offset_um': [self.offset_nm[0] * unit_um(), self.offset_nm[1] * unit_um()],
            'instances': self._summary(doc, by_id), 'seconds': round(time.time() - t0, 2), 'mode': self.mode,
            'cpw_split': self._split_report(split, by_id),
        }

    def _validate(self, doc: dict, by_id: dict, total: dict[str, db.Region]) -> tuple[dict, dict]:
        """Build the document and compare it with the file; an instance that fails to build becomes polygons first."""
        res = manager.build(doc)
        if res.get('errors'):
            for iid in res['errors']:
                spec = by_id.get(iid)
                if spec and spec['kind'] == 'library':  # it did not even build: carry it as polygons
                    by_id[iid] = self._custom_spec(spec['piece'], spec['roles'])
            doc['instances'] = [self._instance(by_id[i['id']], i['id']) for i in doc['instances']]
            res = manager.build(doc)
        built_roles = rl.design_roles(res['design'])
        return res, compare.report(total, built_roles, self.tol_um)

    def _off_instances(self, built: dict, by_id: dict, comparison: dict) -> list[str]:
        """Library instances whose own geometry is not their piece's, or that sit where the check found a difference."""
        tol_nm = tol_nm_of(self.tol_um)
        bad = []
        for iid, spec in by_id.items():
            if spec['kind'] != 'library':
                continue
            mine = rl.design_roles(built['design'], only={iid})
            if not compare.within(compare.xor_roles(spec['roles'], mine), tol_nm):
                bad.append(iid)
        if bad:
            return bad
        marks = [m['bbox'] for m in comparison['markers']]
        for iid, spec in by_id.items():
            if spec['kind'] != 'library':
                continue
            box = rl.bbox_nm(spec['roles'])
            b = [box.left * unit_um(), box.bottom * unit_um(), box.right * unit_um(), box.top * unit_um()]
            if any(m[0] <= b[2] and m[2] >= b[0] and m[1] <= b[3] and m[3] >= b[1] for m in marks):
                bad.append(iid)
        return bad

    def _summary(self, doc: dict, by_id: dict) -> list[dict]:
        """One row per instance for the import report: where it is, and how well it matched or how much it carries."""
        out = []
        for inst in doc['instances']:
            spec = by_id[inst['id']]
            row = {'id': inst['id'], 'kind': spec['kind'], 'component': inst['component'], 'piece': spec['piece']['name'],
                   'x': inst['x'], 'y': inst['y'], 'rotation': inst['rotation'], 'mirror': inst['mirror']}
            if spec['kind'] == 'library':
                m = spec['match']
                row.update(params=inst['params'], exact=m['exact'], max_dev_um=m['max_dev_um'], ratio=m['ratio'])
            else:
                row.update(area_um2=round(rl.total_area(spec['roles']), 3),
                           polygons=sum(r.count() for r in spec['roles'].values()))
            out.append(row)
        return out


def convert(path: str, tool: str, **kwargs) -> dict:
    """Convert a GDS file to a document in `tool`; see Conversion for the keyword arguments and run for the result."""
    return Conversion(path, tool, **kwargs).run()
