"""The Design tab's document: placed component instances plus pin-to-pin connections.

The document does not depend on the layout tool that will build it::

    {
      "tool": "gdsfactory" | "gdswell" | "metal" | "devicelayout",
      "name": "my_chip",
      "chip": {"size_x": 5.0, "size_y": 3.0},                 # mm
      "instances": [
        {"id": "Q1", "component": "double_pad_transmon", "params": {...},
         "x": 0.0, "y": 0.0, "rotation": 0, "mirror": false}  # x, y in mm
      ],
      "etch_bias": 0.3,                                       # optional, um (etch_bias.py)
      "gds_grid_um": [0.005, 0.001],                          # optional, um, coarsest first (gds_grid.py)
      "stack": [...], "fixtures": [...],                      # optional, a multi-chip assembly (stack.py)
      "bump_pads": {"middle": 0.03},                          # a stack with bumps (the IndiumBump shape's when not
                                                              # given; one of the two is needed)
      "hardstop_clearance": 0.1,                              # a stack with hardstops (the HardStop shape's when not
                                                              # given)
      "bump_grid": {"pitch": 0.1, "x": 0.03, "y": 0.03},      # optional, a stack
      "hardstop_grid": {"x": [-1.0, 0, 1.0], "y": [-1.0, 1.0]},  # optional, a stack
      "bump_groups": [{"id": "G1", "members": ["B1", "B2"]}], # optional, a stack
      "flux_holes": [...],                                    # optional (flux_holes.py)
      "opposite_cutouts": [{"id": "LP1", "spacing": 0.003}],  # optional, a stack (opposite_cutouts.py)
      "ground_fillets": [{"id": "GF1", "chip": "chip2", "radius": 0.005, "within": [...]}],  # (ground_fillets.py)
      "ground_patches": [{"id": "GP1", "chip": "chip2", "kind": "cut", "polygon": [...]}],  # (ground_patches.py)
      "gds_layers": [{"id": "Q1", "layer": 7, "datatype": 2, "parts": [...]}],  # (gds_layers.py)
      "terminations": [{"id": "t1", "instance": "Q1", "hint": [0.0, 0.0], "method": "extend"}],  # optional, hint in mm
      "foundry": "my_foundry",                                # optional, a foundry profile id
      "connections": [
        {"id": "c1", "a": {"instance": "Q1", "port": "left_pad"},
                     "b": {"instance": "R1", "port": "o1"},
         "kind": "snap" | "route" | "junction", "params": {...}}
      ]
    }

The etch bias takes every edge of the metal back by that many micrometers. The GDS grid is one database unit (1 nm when
not given, or the finer unit of an imported file) or a coarse and a fine step the geometry is snapped to in turn. The
bump pads give the side of the UBM square under every bump (mm). The bump grid is the square lattice of predetermined
bump positions, ``pitch`` apart and through ``(x, y)`` of the stack's frame. The hardstop grid puts a predetermined
hardstop at every crossing of its x and y lines. A bump group merges its bumps' underbump squares into one rectangle,
reaching ``margin_x`` / ``margin_y`` past them. Opposite cutouts clear the facing chip's metal opposite a component or
route, grown by ``spacing``. Ground fillets round the corners of a chip's ground inside the given polygons. Ground
patches cut a piece out of the ground or fill it with metal. GDS layers set the layer a component or route is written on
for fab. All lengths are in mm in the shared frame.

A *snap* connection moves instance ``b`` so its port meets ``a``'s port (the gdsfactory ``ref.connect``, gdswell
``add_ref_connected`` or Metal pin-to-pin placement). ``b``'s own x, y and rotation are then outputs, not inputs. An
*edge snap* (Qiskit Metal) holds ``b``'s pin on an edge of ``a`` instead: ``a``'s port is ``edge:<element>`` and
``params.edge`` says which edge (edge_anchor.py). A *route* connection leaves both where they are and draws a waveguide
between the two ports with the tool's router.

Only plain validation lives here and no layout library is imported. Every engine, in either Python environment, so
shares one definition of what a valid document is and of the order in which connected instances are placed.
"""
from __future__ import annotations

import copy
import math
import keyword
import re
from typing import Any

from backend.services import gds_grid

from . import edge_anchor
from . import flux_holes as flux_holes_mod
from . import ground_fillets as fillets_mod
from . import ground_patches as patches_mod
from . import gds_layers as gds_layers_mod
from . import opposite_cutouts as cutouts_mod
from . import stack as stack_mod

TOOLS = ('gdsfactory', 'gdswell', 'metal', 'devicelayout')
KINDS = ('snap', 'route', 'junction')
# \Z rather than $, because $ lets a trailing newline through.
_ID = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*\Z')
# Instance ids become variable names in the generated scripts: keep them clear of Python and of the scripts' own names.
RESERVED = frozenset(keyword.kwlist) | {'design', 'gf', 'gw', 'kdb', 'cells', 'PDK', 'np', 'math', 'qm', 'metal',
                                         'designs', 'Dict', 'draw', 'subprocess', 'json', 'os', 'sys',
                                         'QUDES_CHIP', 'QUDES_LAYER_MAP', 'QUDES_GDS_LAYERS', gds_grid.SCRIPT_NAME}
DEFAULT_CHIP = {'size_x': 5.0, 'size_y': 3.0}

# Tools that can only place a component at a multiple of 90 degrees.
_RIGHT_ANGLE_TOOLS = ('gdsfactory', 'gdswell', 'devicelayout')
# Snap params replaced by the checked attachment from edge_anchor.check_attachment.
_ATTACHMENT_KEYS = ('gap', 'face', 'child_edge')
# The foundry a design is made for: a foundry profile id, or none.
_FOUNDRY = r'[a-z][a-z0-9_]{0,31}'


class LayoutDocError(ValueError):
    """A layout document that is not valid. The message is shown to the user."""


def _num(value: Any, what: str, default: float | None = None) -> float:
    """Return `value` as a finite float, or `default` when it is None and a default is given."""
    if value is None and default is not None:
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise LayoutDocError(f'{what} must be a number, got {value!r}') from None
    if number != number or number in (float('inf'), float('-inf')):
        raise LayoutDocError(f'{what} must be finite')
    return number


# A port's name goes into the generated design script as a Python string or a Julia symbol. It is a pin name of
# letters, digits and underscores (a pin named '1' too), or an edge, edge:<element>, the element's name a word of
# letters, digits, _ . - /.
_PORT = re.compile(r'^[A-Za-z0-9_]+\Z')
_EDGE_PORT = re.compile(r'^edge:[A-Za-z0-9_./\-]+\Z')


def _endpoint(raw: Any, what: str) -> dict:
    """Validate one end of a connection and return it as ``{'instance', 'port'}``."""
    if not isinstance(raw, dict) or not raw.get('instance') or not raw.get('port'):
        raise LayoutDocError(f'{what} needs an instance and a port')
    inst, port = str(raw['instance']), str(raw['port'])
    if not _ID.match(inst):
        raise LayoutDocError(f'{what}: instance {inst!r} is not an identifier (letters, digits, underscore)')
    if not (_PORT.match(port) or _EDGE_PORT.match(port)):
        raise LayoutDocError(f'{what}: port {port!r} is not a pin name (letters, digits, underscore) or an edge')
    return {'instance': inst, 'port': port}


def normalize(doc: Any) -> dict:
    """Return a validated, fully defaulted copy of a layout document.

    Parameters
    ----------
    doc : Any
        The document as the Design tab sends it.

    Returns
    -------
    dict
        The document with every default filled in. Optional sections are written only when they hold something, so a
        design without them stays exactly as it was.

    Raises
    ------
    LayoutDocError
        When anything in the document is not valid.
    """
    if not isinstance(doc, dict):
        raise LayoutDocError('The design must be an object')
    tool = doc.get('tool') or 'gdsfactory'
    if tool not in TOOLS:
        raise LayoutDocError(f'Unknown tool {tool!r}; choose one of {", ".join(TOOLS)}')
    name = str(doc.get('name') or 'design')
    if not _ID.match(name):
        raise LayoutDocError(f'Design name {name!r} must be a valid identifier (letters, digits, underscore)')

    chip_in = doc.get('chip') or {}
    chip = {'size_x': _num(chip_in.get('size_x'), 'Chip size_x', DEFAULT_CHIP['size_x']),
            'size_y': _num(chip_in.get('size_y'), 'Chip size_y', DEFAULT_CHIP['size_y'])}
    if chip['size_x'] <= 0 or chip['size_y'] <= 0:
        raise LayoutDocError('Chip size must be positive')

    stack = _stack(doc.get('stack'))
    if stack:
        # The first chip of an assembly is the design's chip.
        chip = {'size_x': stack[0]['size_x'], 'size_y': stack[0]['size_y']}
    chip_ids = [c['id'] for c in stack]

    bias = _num(doc.get('etch_bias'), 'Etch bias', 0.0)
    if bias < 0:
        raise LayoutDocError('The etch bias cannot be negative')

    instances = _instances(doc.get('instances'), tool, chip_ids)
    connections = _connections(doc.get('connections'), tool, instances, bool(stack))
    instance_ids = {i['id'] for i in instances}
    connection_ids = {c['id'] for c in connections}

    out = {'tool': tool, 'name': name, 'chip': chip, 'instances': instances, 'connections': connections}
    foundry = doc.get('foundry')
    if isinstance(foundry, str) and re.fullmatch(_FOUNDRY, foundry):
        out['foundry'] = foundry
    if bias:
        out['etch_bias'] = bias
    try:
        grid = gds_grid.setting(doc.get(gds_grid.KEY))
    except gds_grid.GridError as exc:
        raise LayoutDocError(str(exc)) from None
    if grid:
        out[gds_grid.KEY] = grid
    if stack:
        _add_stack_sections(out, doc, stack, chip_ids, instance_ids, connection_ids)

    try:
        fillets = fillets_mod.normalize(doc.get('ground_fillets'), chip_ids)
    except fillets_mod.FilletError as exc:
        raise LayoutDocError(str(exc)) from None
    if fillets:
        # A single chip's fillets carry no chip.
        out['ground_fillets'] = fillets
    terms = _terminations(doc.get('terminations'), instance_ids)
    if terms:
        out['terminations'] = terms
    try:
        holes = flux_holes_mod.normalize(doc.get('flux_holes'), chip_ids, lambda s: bool(_ID.match(s)))
    except flux_holes_mod.FluxHoleError as exc:
        raise LayoutDocError(str(exc)) from None
    if holes:
        out['flux_holes'] = holes
    try:
        patches = patches_mod.normalize(doc.get('ground_patches'), chip_ids)
    except patches_mod.PatchError as exc:
        raise LayoutDocError(str(exc)) from None
    if patches:
        # The ground cut or filled by hand, from Check ground's Fix buttons.
        out['ground_patches'] = patches
    try:
        gds = gds_layers_mod.normalize(doc.get('gds_layers'), instance_ids, connection_ids)
    except gds_layers_mod.GdsLayerError as exc:
        raise LayoutDocError(str(exc)) from None
    if gds:
        # Metadata only: the design layers stay as they are.
        out['gds_layers'] = gds
    placement_order(out)  # validates: no cycles, one parent per instance
    return out


def _instances(raw_list: Any, tool: str, chip_ids: list[str]) -> list[dict]:
    """Validate the placed instances and return them with every default filled in."""
    instances, ids = [], set()
    for i, raw in enumerate(raw_list or []):
        if not isinstance(raw, dict):
            raise LayoutDocError(f'Instance {i + 1} must be an object')
        iid = str(raw.get('id') or '')
        if not _ID.match(iid):
            raise LayoutDocError(f'Instance id {iid!r} must be a valid identifier (letters, digits, underscore)')
        if iid in RESERVED:
            raise LayoutDocError(f'{iid!r} is reserved; pick another instance id')
        if iid in ids:
            raise LayoutDocError(f'Duplicate instance id {iid!r}')
        ids.add(iid)
        if not raw.get('component'):
            raise LayoutDocError(f'Instance {iid} has no component')
        rotation = _num(raw.get('rotation'), f'{iid} rotation', 0.0) % 360
        if tool in _RIGHT_ANGLE_TOOLS and rotation % 90:
            raise LayoutDocError(f'{iid}: this tool places components at multiples of 90 degrees, got {rotation:g}')
        params = raw.get('params') or {}
        if not isinstance(params, dict):
            raise LayoutDocError(f'{iid}: params must be an object')
        instances.append({
            'id': iid, 'component': str(raw['component']), 'params': copy.deepcopy(params),
            'x': _num(raw.get('x'), f'{iid} x', 0.0), 'y': _num(raw.get('y'), f'{iid} y', 0.0),
            'rotation': rotation, 'mirror': bool(raw.get('mirror', False)),
            **_chip_of(raw, iid, chip_ids),
            **_ui_flags(raw),
        })
    return instances


def _ui_flags(raw: dict) -> dict:
    """Return the instance's UI-only fields, which are kept with the design but do not change the build.

    ``locked`` is the UI lock. ``slide`` makes the instance slide along the route it sits in when it is moved.
    ``on_route`` names the route an airbridge was put down over by the Airbridges tool, which selects and places it
    again with that route.
    """
    flags = {}
    if raw.get('locked'):
        flags['locked'] = True
    if raw.get('slide'):
        flags['slide'] = True
    if raw.get('on_route'):
        flags['on_route'] = str(raw['on_route'])
    return flags


def _connections(raw_list: Any, tool: str, instances: list[dict], stacked: bool) -> list[dict]:
    """Validate the connections and return them with every default filled in.

    A pin may be in at most one connection. An edge is the exception: it holds any number of pins.
    """
    ids = {inst['id'] for inst in instances}
    chip_of = {inst['id']: inst.get('chip') for inst in instances}
    connections, cids, used = [], set(), set()
    for i, raw in enumerate(raw_list or []):
        if not isinstance(raw, dict):
            raise LayoutDocError(f'Connection {i + 1} must be an object')
        cid = str(raw.get('id') or f'c{i + 1}')
        if not _ID.match(cid):
            # The id names the route in the generated design script.
            raise LayoutDocError(f'Connection id {cid!r} must be an identifier (letters, digits, underscore)')
        if cid in cids:
            raise LayoutDocError(f'Duplicate connection id {cid!r}')
        cids.add(cid)
        a, b = _endpoint(raw.get('a'), f'Connection {cid} end a'), _endpoint(raw.get('b'), f'Connection {cid} end b')
        kind = raw.get('kind') or 'snap'
        if kind not in KINDS:
            raise LayoutDocError(f'Connection {cid}: kind must be one of {", ".join(KINDS)}')
        params = _connection_params(cid, raw.get('params') or {}, kind, a, b, tool)
        for end in (a, b):
            if end['instance'] not in ids:
                raise LayoutDocError(f'Connection {cid} refers to unknown instance {end["instance"]!r}')
            if edge_anchor.is_edge_port(a['port']) or edge_anchor.is_edge_port(end['port']):
                # An edge holds any number of pins, and a child's edge is not a pin taken. The pin held can still be
                # in a route or a junction too.
                continue
            key = (end['instance'], end['port'])
            if key in used:
                raise LayoutDocError(f'Port {end["port"]} of {end["instance"]} is already used by another connection')
            used.add(key)
        if a['instance'] == b['instance']:
            raise LayoutDocError(f'Connection {cid} joins {a["instance"]} to itself')
        if stacked and chip_of[a['instance']] != chip_of[b['instance']]:
            raise LayoutDocError(f'Connection {cid} joins {a["instance"]} and {b["instance"]}, which are on different chips; '
                                 'a connection stays on one chip (join chips with bumps)')
        if not isinstance(params, dict):
            raise LayoutDocError(f'Connection {cid}: params must be an object')
        connections.append({'id': cid, 'a': a, 'b': b, 'kind': kind, 'params': copy.deepcopy(params)})
    return connections


def _connection_params(cid: str, params: Any, kind: str, a: dict, b: dict, tool: str) -> Any:
    """Check a connection's edge and attachment params and return them in their normalized form.

    `params` may still not be a dict here. The caller rejects that after the endpoint checks, so the error order holds.
    """
    if edge_anchor.is_edge_port(b['port']) and (kind != 'snap' or not isinstance(params, dict)
                                                or params.get('child_edge') is None):
        raise LayoutDocError(f'Connection {cid}: an edge is the first end of a snap; as the second end it needs params.child_edge (the edge it is held by)')
    if kind == 'snap' and isinstance(params, dict):
        try:
            attach = edge_anchor.check_attachment(params)
        except ValueError as exc:
            raise LayoutDocError(f'Connection {cid}: {exc}') from None
        if attach and tool != 'metal':
            raise LayoutDocError(f'Connection {cid}: a gap, a flush snap or holding a component by its edge needs Qiskit Metal for now')
        kept = {key: value for key, value in params.items() if key not in _ATTACHMENT_KEYS}
        params = {**kept, **attach}
    if edge_anchor.is_edge_port(a['port']):
        if kind != 'snap':
            raise LayoutDocError(f'Connection {cid}: only a snap connection can be to an edge')
        if not isinstance(params, dict):
            raise LayoutDocError(f'Connection {cid}: params must be an object')
        try:
            params = {**params, 'edge': edge_anchor.check(params.get('edge'))}
        except ValueError as exc:
            raise LayoutDocError(f'Connection {cid}: {exc}') from None
    return params


def _add_stack_sections(out: dict, doc: dict, stack: list[dict], chip_ids: list[str],
                        instance_ids: set[str], connection_ids: set[str]) -> None:
    """Validate the sections only a multi-chip stack has and add the ones that hold something to `out`."""
    out['stack'] = stack
    fixtures = _fixtures(doc.get('fixtures'), chip_ids)
    if fixtures:
        out['fixtures'] = fixtures
    pads = _bump_pads(doc.get('bump_pads'))
    if pads:
        # Without it, the IndiumBump shape's.
        out['bump_pads'] = pads
    if any(f['kind'] == 'bump' for f in fixtures) and stack_mod.normalize_pads(pads)['middle'] is None:
        raise LayoutDocError(stack_mod.UBM_MISSING)
    clearance = _hardstop_clearance(doc.get('hardstop_clearance'))
    if clearance is not None:
        # Without it, the HardStop shape's.
        out['hardstop_clearance'] = clearance
    if any(f['kind'] == 'hardstop' for f in fixtures) and stack_mod.clearance_of(out) is None:
        raise LayoutDocError(stack_mod.CLEARANCE_MISSING)
    grid = _bump_grid(doc.get('bump_grid'))
    if grid:
        # The positions bumps may be put at (the Design tab's Use predetermined grid).
        out['bump_grid'] = grid
    hardstop_grid = _hardstop_grid(doc.get('hardstop_grid'))
    if hardstop_grid:
        out['hardstop_grid'] = hardstop_grid
    groups = stack_mod.tidy_groups(_bump_groups(doc.get('bump_groups')), fixtures)
    if groups:
        out['bump_groups'] = groups
    try:
        cuts = cutouts_mod.normalize(doc.get('opposite_cutouts'), instance_ids, connection_ids)
    except cutouts_mod.CutoutError as exc:
        raise LayoutDocError(str(exc)) from None
    if cuts:
        out['opposite_cutouts'] = cuts


def _chip_of(raw: dict, iid: str, chip_ids: list[str]) -> dict:
    """Return ``{'chip': id}`` for an instance of a stacked design, or ``{}`` for a single chip.

    An instance that names no chip stands on the bottom chip.
    """
    if not chip_ids:
        return {}
    chip = raw.get('chip') or chip_ids[0]
    if chip not in chip_ids:
        raise LayoutDocError(f'{iid} is on chip {chip!r}, which is not in the stack ({", ".join(chip_ids)})')
    return {'chip': chip}


def _stack(raw: Any) -> list[dict]:
    """Return the chips of the assembly, bottom to top (see stack.py), or ``[]`` for a single-chip design."""
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise LayoutDocError('stack must be a list of chips')
    chips, seen = [], set()
    for i, c in enumerate(raw, 1):
        if not isinstance(c, dict):
            raise LayoutDocError(f'Chip {i} of the stack must be an object')
        cid = str(c.get('id') or f'chip{i}')
        if not _ID.match(cid) or cid in seen:
            raise LayoutDocError(f'Chip id {cid!r} must be a unique identifier (letters, digits, underscore)')
        seen.add(cid)
        chip = {
            'id': cid, 'name': str(c.get('name') or cid),
            'size_x': _num(c.get('size_x'), f'{cid} size_x', DEFAULT_CHIP['size_x']),
            'size_y': _num(c.get('size_y'), f'{cid} size_y', DEFAULT_CHIP['size_y']),
            'thickness': _required(c.get('thickness'), f'{cid} thickness',
                                   f'Chip {cid} has no thickness: set it (mm) in the Chip stack panel'),
            'material': str(c.get('material') or 'silicon'),
            'flipped': bool(c.get('flipped', False)),
            'dx': _num(c.get('dx'), f'{cid} dx', 0.0), 'dy': _num(c.get('dy'), f'{cid} dy', 0.0),
            'gap': _required(c.get('gap'), f'{cid} gap', f'Chip {cid} has no gap to the chip below it (the bump height): '
                             'set it in the Chip stack panel') if i > 1 else 0.0,
        }
        if chip['size_x'] <= 0 or chip['size_y'] <= 0 or chip['thickness'] <= 0:
            raise LayoutDocError(f'{cid}: the size and the thickness must be positive')
        if chip['gap'] < 0:
            raise LayoutDocError(f'{cid}: the gap to the chip below cannot be negative')
        chips.append(chip)
    return chips


def _required(value: Any, what: str, missing: str) -> float:
    """Read a size the user must give, as there is no built-in one. `missing` is the error when it is not there."""
    if value is None or (isinstance(value, str) and not value.strip()):
        raise LayoutDocError(missing)
    return _num(value, what)


def _bump_pads(raw: Any) -> dict:
    """Return the underbump size ``{'middle'}`` (the UBM square's side, mm), or ``{}`` when none is given.

    Without one, the IndiumBump shape's is used. Other keys are ignored.
    """
    if raw in (None, {}):
        return {}
    if not isinstance(raw, dict):
        raise LayoutDocError('bump_pads must be an object')
    if raw.get('middle') is None:
        return {}
    middle = _num(raw['middle'], 'bump_pads.middle')
    if middle <= 0:
        raise LayoutDocError('bump_pads.middle: the side must be positive')
    return {'middle': middle}


def _hardstop_clearance(raw: Any) -> float | None:
    """Return the side of the opening in the metal around every hardstop (mm, 0 for none), or None when not given."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None
    clearance = _num(raw, 'hardstop_clearance')
    if clearance < 0:
        raise LayoutDocError('hardstop_clearance cannot be negative')
    return clearance


def _bump_grid(raw: Any) -> dict:
    """Return the predetermined bump grid ``{'pitch', 'x', 'y'}``, or ``{}`` when there is none.

    The pitch is the lattice spacing and ``(x, y)`` a point it goes through, all in mm.
    """
    if raw in (None, {}):
        return {}
    if not isinstance(raw, dict):
        raise LayoutDocError('bump_grid must be an object {pitch, x, y}')
    pitch = _num(raw.get('pitch'), 'bump_grid.pitch')
    if not (math.isfinite(pitch) and pitch > 0):
        raise LayoutDocError('bump_grid.pitch must be positive')
    return {'pitch': pitch, 'x': _num(raw.get('x'), 'bump_grid.x', 0.0), 'y': _num(raw.get('y'), 'bump_grid.y', 0.0)}


def _hardstop_grid(raw: Any) -> dict:
    """Return the predetermined hardstop lines ``{'x': [...], 'y': [...]}``, sorted and without repeats.

    A hardstop goes at every crossing of these lines (mm, the stack's frame), so a 4 x 4 grid has four of each.
    Returns ``{}`` when there is no grid.
    """
    if raw in (None, {}):
        return {}
    if not isinstance(raw, dict):
        raise LayoutDocError('hardstop_grid must be an object {x: [...], y: [...]}')
    grid = {}
    for axis in ('x', 'y'):
        values = raw.get(axis)
        if not isinstance(values, list) or not values:
            raise LayoutDocError(f'hardstop_grid.{axis} must be a list of positions (mm)')
        positions = [_num(v, f'hardstop_grid.{axis}') for v in values]
        if not all(math.isfinite(v) for v in positions):
            raise LayoutDocError(f'hardstop_grid.{axis} must be numbers')
        grid[axis] = sorted(set(positions))
    return grid


def _bump_groups(raw: Any) -> list[dict]:
    """Return the merged underbump groups ``[{id, members: [bump id]}]`` as given.

    stack.tidy_groups then keeps the ones that still mean something. A member that is gone is dropped, not an error.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise LayoutDocError('bump_groups must be a list')
    groups = []
    for i, g in enumerate(raw, 1):
        if not isinstance(g, dict) or not isinstance(g.get('members'), list):
            raise LayoutDocError(f'Bump group {i} must be an object with a list of members')
        gid = str(g.get('id') or f'G{i}')
        if not _ID.match(gid):
            raise LayoutDocError(f'Bump group id {gid!r} must be an identifier')
        group = {'id': gid, 'members': [str(m) for m in g['members']]}
        # How far the group's rectangle reaches past its members' squares (mm).
        for key in ('margin_x', 'margin_y'):
            margin = _num(g.get(key), f'Bump group {gid}: {key}', 0.0)
            if margin < 0:
                raise LayoutDocError(f'Bump group {gid}: {key} cannot be negative')
            if margin > 0:
                group[key] = margin
        groups.append(group)
    return groups


def fixture_name(kind: str) -> str:
    """Return the Component Builder component every bump or hardstop takes the shape of once it is drawn.

    These are fixture_parts.NAMES.
    """
    return {'bump': 'IndiumBump', 'hardstop': 'HardStop'}[kind]


def _fixtures(raw: Any, chip_ids: list[str]) -> list[dict]:
    """Return the bumps and hardstops as ``{id, kind, shape, x, y, size, chip}``.

    A fixture stands on `chip` and reaches the chip above it. Its default size comes from the IndiumBump or HardStop
    part file.
    """
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise LayoutDocError('fixtures must be a list')
    fixtures, seen = [], set()
    for i, f in enumerate(raw, 1):
        if not isinstance(f, dict):
            raise LayoutDocError(f'Fixture {i} must be an object')
        fid = str(f.get('id') or f'f{i}')
        if not _ID.match(fid) or fid in seen:
            raise LayoutDocError(f'Fixture id {fid!r} must be a unique identifier')
        seen.add(fid)
        kind = f.get('kind') or 'bump'
        if kind not in stack_mod.FIXTURE_KINDS:
            raise LayoutDocError(f'Fixture {fid}: kind must be one of {", ".join(stack_mod.FIXTURE_KINDS)}')
        part = stack_mod._parts()[kind]  # the IndiumBump / HardStop shape, when the user has drawn one
        what = 'bump' if kind == 'bump' else 'hardstop'
        shape = f.get('shape') or part['shape']
        if not shape:
            raise LayoutDocError(f'{what.capitalize()} {fid} has no shape: set round or square in the Chip stack panel'
                                 f' (or define the {fixture_name(kind)} shape)')
        if shape not in stack_mod.FIXTURE_SHAPES:
            raise LayoutDocError(f'Fixture {fid}: shape must be one of {", ".join(stack_mod.FIXTURE_SHAPES)}')
        chip = f.get('chip') or chip_ids[0]
        if chip not in chip_ids[:-1]:
            raise LayoutDocError(f'Fixture {fid} stands on chip {chip!r}, which has no chip above it in the stack')
        if f.get('size') is None and part['size'] is None:
            raise LayoutDocError(f'{what.capitalize()} {fid} has no size: set it in the Chip stack panel'
                                 f' (or define the {fixture_name(kind)} shape)')
        size = _num(f.get('size'), f'{fid} size', part['size'])
        if size <= 0:
            raise LayoutDocError(f'Fixture {fid}: the size must be positive')
        fixtures.append({'id': fid, 'kind': kind, 'shape': shape, 'x': _num(f.get('x'), f'{fid} x', 0.0),
                         'y': _num(f.get('y'), f'{fid} y', 0.0), 'size': size, 'chip': chip})
    return fixtures


TERMINATION_METHODS = ('extend', 'ground')


def _is_point(hint: Any) -> bool:
    """Return True when `hint` is two finite numbers (booleans do not count)."""
    if not isinstance(hint, (list, tuple)) or len(hint) != 2:
        return False
    for value in hint:
        if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
            return False
    return True


def _terminations(raw: Any, ids: set[str]) -> list[dict]:
    """Return the short-to-ground terminations as ``{id, instance, hint: [x, y], method}`` (see terminations.py)."""
    if raw in (None, []):
        return []
    if not isinstance(raw, list):
        raise LayoutDocError('terminations must be a list')
    terminations, seen = [], set()
    for i, t in enumerate(raw, 1):
        if not isinstance(t, dict):
            raise LayoutDocError(f'Termination {i} must be an object')
        tid = str(t.get('id') or f't{i}')
        if not _ID.match(tid) or tid in seen:
            raise LayoutDocError(f'Termination id {tid!r} must be a unique identifier')
        seen.add(tid)
        if t.get('instance') not in ids:
            raise LayoutDocError(f"Termination {tid} refers to unknown instance {t.get('instance')!r}")
        hint = t.get('hint')
        if not _is_point(hint):
            raise LayoutDocError(f'Termination {tid}: hint must be two numbers [x, y] (mm)')
        method = t.get('method') or 'extend'
        if method not in TERMINATION_METHODS:
            raise LayoutDocError(f"Termination {tid}: method must be one of {', '.join(TERMINATION_METHODS)}")
        terminations.append({'id': tid, 'instance': t['instance'], 'hint': [float(hint[0]), float(hint[1])],
                             'method': method})
    return terminations


def placement_order(doc: dict) -> list[dict]:
    """Return the snap connections in the order they must be applied.

    Each step moves its ``b`` instance onto ``a``, whose own position is already final.

    Parameters
    ----------
    doc : dict
        A normalized document.

    Returns
    -------
    list of dict
        Steps ``{'child', 'child_port', 'parent', 'parent_port', 'connection'}``.

    Raises
    ------
    LayoutDocError
        When an instance is moved by two snap connections, or the snaps form a loop. Either would over-constrain the
        positions.
    """
    snaps = [c for c in doc['connections'] if c['kind'] == 'snap']
    parent_of: dict[str, dict] = {}
    for c in snaps:
        child = c['b']['instance']
        if child in parent_of:
            raise LayoutDocError(
                f'{child} is positioned by two snap connections ({parent_of[child]["id"]} and {c["id"]}); '
                'make one of them a route')
        parent_of[child] = c
    # A snap loop is a parent chain that comes back to its start.
    for start in parent_of:
        seen, current = {start}, start
        while current in parent_of:
            current = parent_of[current]['a']['instance']
            if current in seen:
                raise LayoutDocError(f'Snap connections form a loop through {current}; make one of them a route')
            seen.add(current)

    order: list[dict] = []
    placed = {i['id'] for i in doc['instances']} - set(parent_of)
    pending = dict(parent_of)
    while pending:
        ready = [(child, c) for child, c in pending.items() if c['a']['instance'] in placed]
        if not ready:  # unreachable after the loop check, kept as a guard
            raise LayoutDocError('Snap connections cannot be ordered')
        for child, c in ready:
            order.append({'child': child, 'child_port': c['b']['port'], 'parent': c['a']['instance'],
                          'parent_port': c['a']['port'], 'connection': c['id']})
            placed.add(child)
            del pending[child]
    return order


def routes(doc: dict) -> list[dict]:
    """Return the *route* connections of a normalized document."""
    return [c for c in doc['connections'] if c['kind'] == 'route']


def junctions(doc: dict) -> list[dict]:
    """Return the *junction* connections of a normalized document.

    A junction connection is a junction class of the design tool between two pins facing each other across a gap,
    built by Qiskit Metal (engine_metal._junction). Its params are junction_class, junction (that class's options),
    leads, lead_width, offset, turn, cutout_class, cutout, and the drawn paths and spots.
    """
    return [c for c in doc['connections'] if c['kind'] == 'junction']


def instance_by_id(doc: dict) -> dict[str, dict]:
    """Return the document's instances keyed by id."""
    return {i['id']: i for i in doc['instances']}


def py_literal(value: Any) -> str:
    """Return JSON-like data as Python source: True, False and None rather than true, false and null."""
    return repr(value)
