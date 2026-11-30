"""From the sheet to subsystems: which parts form which circuit, which blocks there are, and what each coupling joins.

A circuit (island) is a connected group of netlist parts. Parts are joined when they share a node that is not ground.
Every ground symbol is the same node, so two qubits that share only the ground are two circuits.

A subsystem block is a one-terminal part whose link is its own node.

A coupling is wired by its two terminals to one subsystem each: to a block's link, or to any node or part terminal of
a circuit. The terminal only says which circuit; the operator is chosen on the coupling.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from backend.services.schematic import common
from backend.services.schematic.common import SchematicError
from backend.services.schematic.scq import catalog

_PART_TERMINALS = ('1', '2')


@dataclass
class Island:
    """A connected group of netlist parts, which becomes one scqubits Circuit.

    Attributes
    ----------
    name : str
        ``circuit_<first part>``, or the id of its settings part.
    parts : list of dict
        The netlist parts, in drawing order.
    ground : bool
        Whether a part touches ground.
    nodes : dict
        Node key -> scqubits node index (1 and up; ground is 0).
    settings : dict or None
        The ``circuit`` settings component, if any.
    mutuals : list of dict
        The ``ml`` mutual inductances between its inductors.
    """

    name: str
    parts: list[dict]
    ground: bool
    nodes: dict = field(default_factory=dict)
    settings: dict | None = None
    mutuals: list[dict] = field(default_factory=list)


@dataclass
class Layout:
    """The subsystems and couplings of a sheet.

    Attributes
    ----------
    islands : list of Island
        The circuits.
    blocks : list of dict
        The subsystem block components.
    couplings : list of dict
        The coupling components.
    owner : dict
        Node key -> ``('block', id)`` or ``('island', name)``.
    order : list of tuple
        The subsystems in drawing order, as ``('block', id)`` or ``('island', name)``.
    nets : dict
        (component, terminal) -> node key.
    """

    islands: list[Island]
    blocks: list[dict]
    couplings: list[dict]
    owner: dict
    order: list[tuple]
    nets: dict = field(default_factory=dict)


def _wired(doc: dict) -> set[tuple[str, str]]:
    """Every (component, terminal) that a wire ends on."""
    return {(w[end]['component'], w[end]['terminal']) for w in doc['wires'] for end in ('a', 'b')}


def analyze(doc: dict) -> Layout:
    """Return the circuits, blocks and couplings of a normalized document.

    Raises
    ------
    SchematicError
        If a part is not connected, settings or mutuals point at the wrong parts, a block's link is misused, or the
        sheet has no subsystem.
    """
    comps = doc['components']
    index = {c['id']: i for i, c in enumerate(comps)}
    nets = common.net_map(doc, catalog.terminals_of)
    gnd = nets[common.GND]

    parts = [c for c in comps if c['type'] in catalog.NETLIST_TYPES]
    _check_parts(parts, nets, _wired(doc))
    islands, by_part = _islands(parts, comps, index, nets, gnd)
    _attach_settings(islands, by_part, comps)
    _attach_mutuals(by_part, comps)

    owner: dict = {}
    for island in islands:
        for node in island.nodes:
            owner[node] = ('island', island.name)
    blocks = [c for c in comps if c['type'] in catalog.BLOCK_TYPES]
    for c in blocks:
        node = nets[(c['id'], 'l')]
        if node == gnd:
            raise SchematicError(f"{c['id']}: its link terminal cannot be connected to ground", c['id'])
        if node in owner:
            kind, who = owner[node]
            wired_to = f'a part of {who}' if kind == 'island' else who
            raise SchematicError(f"{c['id']}: its link terminal is only for couplings, but it is wired to " + wired_to,
                                 c['id'])
        owner[node] = ('block', c['id'])
    couplings = [c for c in comps if c['type'] == 'coupling']

    first_position = {('block', c['id']): index[c['id']] for c in blocks}
    first_position |= {('island', i.name): min(index[c['id']] for c in i.parts) for i in islands}
    order = sorted(first_position, key=first_position.get)
    if not order:
        raise SchematicError('The sheet has no circuit parts and no qubit or resonator blocks yet')
    return Layout(islands, blocks, couplings, owner, order, nets)


def _check_parts(parts: list[dict], nets: dict, wired: set) -> None:
    """Every netlist part has both terminals wired, on two different nodes."""
    for c in parts:
        for terminal in _PART_TERMINALS:
            if (c['id'], terminal) not in wired:
                raise SchematicError(f"{c['id']}: terminal {terminal} is not connected to anything", c['id'])
        if nets[(c['id'], '1')] == nets[(c['id'], '2')]:
            raise SchematicError(f"{c['id']} has both terminals on the same node, so it does nothing", c['id'])


def _islands(parts: list[dict], comps: list[dict], index: dict, nets: dict,
             gnd) -> tuple[list[Island], dict[str, Island]]:
    """The islands in drawing order, and the island of each part id.

    Parts are joined through the non-ground nodes they share. Island names avoid every component id.
    """
    parent: dict = {}

    def find(x):
        return common.find_root(parent, x)

    for c in parts:
        live = [n for n in (nets[(c['id'], '1')], nets[(c['id'], '2')]) if n != gnd]
        for node in live:
            find(node)
        if len(live) == 2:
            parent[find(live[0])] = find(live[1])
    groups: dict = {}
    for c in parts:
        node_1, node_2 = nets[(c['id'], '1')], nets[(c['id'], '2')]
        root = find(node_1 if node_1 != gnd else node_2)
        groups.setdefault(root, []).append(c)

    taken = {c['id'] for c in comps}
    islands: list[Island] = []
    by_part: dict[str, Island] = {}
    for group in sorted(groups.values(), key=lambda g: min(index[c['id']] for c in g)):
        touches_ground = any(nets[(c['id'], t)] == gnd for c in group for t in _PART_TERMINALS)
        name = f"circuit_{group[0]['id']}"
        while name in taken:
            name += '_'
        taken.add(name)
        island = Island(name, group, touches_ground)
        # Node numbers follow the order in which the terminals are met.
        for c in group:
            for terminal in _PART_TERMINALS:
                node = nets[(c['id'], terminal)]
                if node != gnd and node not in island.nodes:
                    island.nodes[node] = len(island.nodes) + 1
        islands.append(island)
        for c in group:
            by_part[c['id']] = island
    return islands, by_part


def _attach_settings(islands: list[Island], by_part: dict[str, Island], comps: list[dict]) -> None:
    """Give each ``circuit`` settings part to the island of the part it names; the island takes its id as name."""
    for settings in (c for c in comps if c['type'] == 'circuit'):
        ref = settings['params'].get('part', '').strip()
        if ref not in by_part:
            raise SchematicError(f"{settings['id']}: choose a part of the circuit these settings are for",
                                 settings['id'])
        island = by_part[ref]
        if island.settings is not None:
            raise SchematicError(f"{settings['id']} and {island.settings['id']} both set the same circuit",
                                 settings['id'])
        island.settings = settings
        island.name = settings['id']
    names = [i.name for i in islands]
    if len(set(names)) != len(names):
        raise SchematicError('Two circuits have the same name')


def _attach_mutuals(by_part: dict[str, Island], comps: list[dict]) -> None:
    """Give each ``ml`` mutual inductance to the island of the two inductors it couples."""
    for c in comps:
        if c['type'] != 'ml':
            continue
        first, second = c['params'].get('l1', ''), c['params'].get('l2', '')
        for ref in (first, second):
            if ref not in by_part or next(x for x in comps if x['id'] == ref)['type'] != 'inductor':
                raise SchematicError(f"{c['id']}: choose the two inductors it couples", c['id'])
        if first == second:
            raise SchematicError(f"{c['id']} couples {first} to itself", c['id'])
        if by_part[first] is not by_part[second]:
            raise SchematicError(f"{c['id']}: {first} and {second} are in different circuits", c['id'])
        by_part[first].mutuals.append(c)


def sides(layout: Layout, c: dict) -> tuple[tuple, tuple]:
    """Return the two subsystems coupling `c` joins, each as ``('block', id)`` or ``('island', name)``."""
    nets = layout.nets
    found = []
    for terminal in _PART_TERMINALS:
        node = nets[(c['id'], terminal)]
        who = layout.owner.get(node)
        if who is None:
            raise SchematicError(f"{c['id']}: terminal {terminal} is not wired to a qubit, a resonator or a circuit",
                                 c['id'])
        found.append(who)
    if found[0] == found[1]:
        raise SchematicError(
            f"{c['id']} joins {found[0][1]} to itself; wire its two terminals to two different subsystems", c['id'])
    return found[0], found[1]
