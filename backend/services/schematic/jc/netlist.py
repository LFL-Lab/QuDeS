"""The JosephsonCircuits engine's setup and netlist: a JC document becomes the package's netlist directly.

The netlist has ``P`` ports with their parallel ``R``, then ``R``, ``C``, ``L``, ``Lj`` and ``K`` rows, one row per
element in the package's own vocabulary: ``[name, node1, node2, value]`` in SI units. A ``K`` row names two inductors
instead of two nodes. Nothing is translated from another engine's document and nothing is approximated. What the
package cannot express (lines, Touchstone blocks) is not in this engine's library to begin with.

Three workarounds keep the package happy without changing the physics:

- JosephsonCircuits takes any resistor across a port's node pair as the port's own impedance, and allows only one.
  A resistor of the schematic across a port therefore goes through a femtohenry in series (about 0.0002 ohm at 30 GHz).
- With DC (three-wave mixing) every node needs an inductive path to ground, or the DC flux equations are singular.
  One millihenry from each such group of nodes to ground is invisible at GHz (see `_anchor_dc`).
- A SQUID is two ``Lj`` between the same two nodes, the second in series with the loop inductance. Their critical
  currents add up to the effective critical current at the flux.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
from scipy import constants

from backend.services.schematic import common
from backend.services.schematic.common import GND, SchematicError
from backend.services.schematic.jc import catalog
from backend.services.schematic.units import QuantityError, parse_quantity

PHI0 = constants.h / (2 * constants.e)  # flux quantum, Wb
SERIES_STUB_H = 1e-15      # H, see the module docstring
DC_ANCHOR_H = 1e-3         # H, see _anchor_dc()
MAX_NODES = 6000           # in the whole netlist
MAX_SIGNAL_POINTS = 2001

# The problem size grows fast with the number of pump tones. These caps on the harmonics keep it solvable.
_MAX_NPUMP_ONE_TONE = 40
_MAX_NPUMP_TWO_TONES = 10
_MAX_NMOD_ONE_TONE = 30
_MAX_NMOD_TWO_TONES = 6
# Below this fraction of its zero-flux value the SQUID's critical current counts as suppressed.
_SQUID_SUPPRESSED = 1e-12


def quantity(c: dict, key: str, *, positive: bool = False, nonneg: bool = False) -> float:
    """Return parameter `key` of component `c` in SI units (see ``common.quantity``)."""
    return common.quantity(c, catalog.COMPONENTS, key, positive=positive, nonneg=nonneg)


# ------------------------------------------------------------------ the setup

@dataclass
class HbSetup:
    """The parsed harmonic-balance setup of a document.

    Attributes
    ----------
    signal_hz : numpy.ndarray
        The signal frequencies, Hz.
    pumps : list of dict
        Per pump tone: ``hz``, ``port`` (1-based, as in the S-parameters) and ``dbm``.
    dc_port : int
        The port the DC bias enters, 1-based.
    dc_a : float
        The DC bias current, A.
    npump, nmod : int
        Number of pump and signal (modulation) harmonics.
    mixing : str
        ``'four'`` or ``'both'`` (three- and four-wave mixing).
    """

    signal_hz: np.ndarray
    pumps: list[dict]
    dc_port: int
    dc_a: float
    npump: int
    nmod: int
    mixing: str

    @property
    def tones(self) -> int:
        """Number of pump tones."""
        return len(self.pumps)


def _q(text, unit: str, what: str) -> float:
    """`text` read in `unit`, in SI units; a reading error becomes a SchematicError."""
    try:
        return parse_quantity(text, unit, what)
    except QuantityError as exc:
        raise SchematicError(str(exc)) from None


def _whole(text, what: str, lo: int, hi: int) -> int:
    """`text` as a whole number from `lo` to `hi`."""
    value = _q(text, '', what)
    if value != int(value) or not lo <= value <= hi:
        raise SchematicError(f'{what} must be a whole number from {lo} to {hi}')
    return int(value)


def parse_setup(doc: dict, nports: int) -> HbSetup:
    """Read the harmonic-balance setup of a normalized document.

    Parameters
    ----------
    doc : dict
        The normalized document.
    nports : int
        Number of ports in the schematic; pump and DC ports must be among them.

    Raises
    ------
    SchematicError
        On any value out of range.
    """
    hb = doc['hb']
    start_hz = _q(hb['signal']['start'], 'GHz', 'Signal start')
    stop_hz = _q(hb['signal']['stop'], 'GHz', 'Signal stop')
    points = _whole(hb['signal']['points'], 'Signal points', 1, MAX_SIGNAL_POINTS)
    if start_hz <= 0 or (points > 1 and stop_hz <= start_hz):
        raise SchematicError('The signal sweep needs a start above 0 and a stop above the start')
    highest_port = max(nports, 1)
    pumps = []
    for number, pump in enumerate(hb['pumps'], 1):
        freq_hz = _q(pump['freq'], 'GHz', f'Pump {number} frequency')
        port = _whole(pump['port'], f'Pump {number} port', 1, highest_port)
        dbm = _q(pump['power'], '', f'Pump {number} power (dBm)')
        if freq_hz <= 0:
            raise SchematicError(f'Pump {number} frequency must be above 0')
        pumps.append({'hz': freq_hz, 'port': port, 'dbm': dbm})
    if len(pumps) == 2 and math.isclose(pumps[0]['hz'], pumps[1]['hz'], rel_tol=1e-9):
        raise SchematicError('The two pump tones need different frequencies')

    tones = len(pumps)
    if tones < 2:
        max_npump, max_nmod = _MAX_NPUMP_ONE_TONE, _MAX_NMOD_ONE_TONE
    else:
        max_npump, max_nmod = _MAX_NPUMP_TWO_TONES, _MAX_NMOD_TWO_TONES
    npump = _whole(hb['npump'], 'Pump harmonics', 1, max_npump)
    nmod = _whole(hb['nmod'], 'Signal harmonics', 1, max_nmod)
    dc_a = _q(hb['dc']['current'], 'uA', 'DC bias current')
    if dc_a and not tones:
        raise SchematicError('A DC bias needs at least one pump tone (the solver runs the linear response without one)')
    if dc_a and hb['mixing'] != 'both':
        raise SchematicError("A DC bias needs the mixing set to 'three- and four-wave' (the DC term is an even mode)")

    if points == 1:
        signal_hz = np.array([start_hz])
    else:
        signal_hz = np.linspace(start_hz, stop_hz, points)
    if dc_a:
        dc_port = _whole(hb['dc']['port'], 'DC bias port', 1, highest_port)
    else:
        dc_port = 1
    return HbSetup(signal_hz=signal_hz, pumps=pumps, dc_port=dc_port, dc_a=dc_a,
                   npump=npump, nmod=nmod, mixing=hb['mixing'])


# ------------------------------------------------------------------ the netlist

@dataclass
class Translation:
    """A document translated to the package's netlist.

    Attributes
    ----------
    circuit : list of list
        The netlist rows ``[name, node1, node2, value]``.
    nports : int
        Number of ports.
    ports : list of dict
        Per port, in port-number order: ``id`` and ``z0`` (ohm).
    junctions : list of dict
        Per ``Lj`` row: ``name``, the component ``id``, nodes ``a`` and ``b`` and ``lj`` (H).
    warnings : list of str
        What was ignored and why.
    """

    circuit: list[list]
    nports: int
    ports: list[dict]
    junctions: list[dict]
    warnings: list[str] = field(default_factory=list)


def lossy(value: float, tand: float) -> float | complex:
    """Return a capacitance or inductance with a loss tangent the way the package takes it, ``value / (1 + i tanδ)``."""
    if tand == 0:
        return value
    return complex(value / (1 + 1j * tand))


def squid_junctions(c: dict) -> tuple[list[float], float]:
    """Return the junctions of a SQUID component.

    Returns
    -------
    ljs : list of float
        The Josephson inductance of each of the two junctions, H. Empty when the flux suppresses the critical current.
    cj : float
        The SQUID's capacitance, F.

    Notes
    -----
    The loop is taken as small, so the flux enters only through the effective critical current
    ``Ic(Φ) = Ic_sum √(cos²(πΦ/Φ0) + d² sin²(πΦ/Φ0))``, shared by the two junctions in the ratio of their own
    critical currents ``(1 - d) / 2`` and ``(1 + d) / 2``.
    """
    ic_sum = quantity(c, 'ic', positive=True)
    asymmetry = quantity(c, 'asym')
    if not 0 <= asymmetry <= 1:
        raise SchematicError(f"{c['id']} asymmetry must be between 0 and 1", c['id'])
    phase = math.pi * quantity(c, 'flux')
    ic_eff = ic_sum * math.sqrt(math.cos(phase) ** 2 + asymmetry ** 2 * math.sin(phase) ** 2)
    cj = quantity(c, 'cj', nonneg=True)
    if ic_eff < _SQUID_SUPPRESSED * ic_sum:
        return [], cj
    scale = ic_eff / ic_sum
    critical_currents = [ic_sum * (1 - asymmetry) / 2 * scale, ic_sum * (1 + asymmetry) / 2 * scale]
    return [PHI0 / (2 * math.pi * ic) for ic in critical_currents if ic > 0], cj


def _anchor_dc(rows: list[list], add) -> None:
    """Give every group of nodes an inductive path to ground for the DC solution.

    JosephsonCircuits' DC solution needs every node to reach ground through inductors. A node held only by capacitors
    and resistors has no DC flux equation, and the system is singular. One millihenry to ground from each such group of
    nodes fixes it and is invisible at GHz (30 kohm at 5 MHz, 30 Mohm at 5 GHz).
    """
    parent: dict[str, str] = {'0': '0'}

    def find(x: str) -> str:
        return common.find_root(parent, x)

    nodes: list[str] = []
    for name, a, b, _ in rows:
        if name.startswith('K'):  # a coupling joins no nodes
            continue
        for node in (a, b):
            if node not in nodes:
                nodes.append(node)
        if name.startswith('L'):  # L and Lj
            parent[find(a)] = find(b)
        else:
            for node in (a, b):
                find(node)
    anchored = {find('0')}
    for node in nodes:
        root = find(node)
        if root not in anchored:
            anchored.add(root)
            add('L', node, '0', DC_ANCHOR_H)


def _visible(comps: list[dict], elems: list[tuple[str, list]], port_nodes: list, gnd: tuple) -> set[str]:
    """The ids of the elements a port can see, through the wires and through the mutual inductances.

    An inductor coupled to a visible one is visible, with everything on its side of the circuit, though no wire joins
    them.
    """
    keys = dict(elems)
    pairs = []
    for c in comps:
        if c['type'] == 'mutual':
            pairs.append((c['params'].get('l1', '').strip(), c['params'].get('l2', '').strip()))
    seeds = set(port_nodes)
    while True:
        alive = common.visible_from(seeds, elems, gnd)
        grown = set()
        for first, second in pairs:
            for one, other in ((first, second), (second, first)):
                if one in alive and other in keys:
                    grown.update(keys[other])
        grown -= {gnd}
        if grown <= seeds:
            return alive
        seeds |= grown


class _Netlist:
    """The netlist being built: package node names and numbered element rows."""

    def __init__(self, gnd: tuple):
        self.names: dict = {gnd: '0'}
        self.counter = {'R': 0, 'C': 0, 'L': 0, 'Lj': 0, 'K': 0}
        self.rows: list[list] = []

    def node(self, key) -> str:
        """The package's name of node `key`, numbered in order of first use."""
        if key not in self.names:
            self.names[key] = str(len(self.names))
        return self.names[key]

    def add(self, kind: str, a: str, b: str, value) -> str:
        """Append an element row of `kind` and return its name, e.g. ``'L3'``."""
        self.counter[kind] += 1
        name = f'{kind}{self.counter[kind]}'
        self.rows.append([name, a, b, value])
        return name


def translate(doc: dict, setup: HbSetup) -> Translation:
    """Return the normalized document as a JosephsonCircuits netlist.

    Raises
    ------
    SchematicError
        If there is no port, a port is grounded, a value is invalid, or the circuit has too many nodes.
    """
    nets = common.net_map(doc, catalog.terminals_of)
    gnd = nets[GND]
    comps = doc['components']
    by_id = {c['id']: c for c in comps}
    ports = common.port_numbers([c for c in comps if c['type'] == 'port'])
    if not ports:
        raise SchematicError('Add at least one port to the schematic (a Port from the Ports & wires group)')

    port_nodes = [nets[(c['id'], 'p')] for c in ports]
    for c, port_node in zip(ports, port_nodes, strict=True):
        if port_node == gnd:
            raise SchematicError(f"{c['id']} is connected to ground", c['id'])
    elems = []
    for c in comps:
        if c['type'] in catalog.NODE_TYPES or c['type'] in catalog.COUPLINGS or c['type'] == 'port':
            continue
        elems.append((c['id'], [nets[(c['id'], t)] for t in catalog.terminals_of(c['type'], c['params'])]))
    alive = _visible(comps, elems, port_nodes, gnd)
    warnings = [f'{cid} is not connected to any port, so it was ignored' for cid, _ in elems if cid not in alive]

    netlist = _Netlist(gnd)
    port_pairs = [{netlist.node(key), '0'} for key in port_nodes]
    out_ports = []
    for number, (c, key) in enumerate(zip(ports, port_nodes, strict=True), 1):
        z0 = quantity(c, 'z0', positive=True)
        netlist.rows.append([f'P{number}', netlist.node(key), '0', number])
        netlist.add('R', netlist.node(key), '0', float(z0))
        out_ports.append({'id': c['id'], 'z0': z0})

    junctions: list[dict] = []
    # Node pair -> the junction between them. The package takes only one junction per node pair.
    junction_pairs: dict[frozenset, str] = {}
    # Component id -> the name of its L row, which K rows refer to.
    inductors: dict[str, str] = {}
    for cid, keys in elems:
        if cid not in alive:
            continue
        a, b = (netlist.node(k) for k in keys)
        if keys[0] == keys[1]:
            warnings.append(f'{cid} has both terminals on the same node, so it has no effect')
            continue
        _add_element(netlist, by_id[cid], a, b, port_pairs, junctions, junction_pairs, inductors)
        if len(netlist.names) > MAX_NODES:
            raise SchematicError(f'The circuit has more than {MAX_NODES} nodes')

    for c in comps:
        if c['type'] == 'mutual':
            _add_mutual(c, by_id, inductors, netlist.add, warnings)
    if setup.mixing == 'both':
        _anchor_dc(netlist.rows, netlist.add)
    return Translation(netlist.rows, len(ports), out_ports, junctions, warnings)


def _add_element(netlist: _Netlist, c: dict, a: str, b: str, port_pairs: list[set], junctions: list[dict],
                 junction_pairs: dict[frozenset, str], inductors: dict[str, str]) -> None:
    """Append the rows of one two-terminal component between package nodes `a` and `b`."""
    cid = c['id']
    type_ = c['type']
    if type_ == 'resistor':
        resistance = quantity(c, 'r', positive=True)
        if {a, b} in port_pairs:
            # A femtohenry in series keeps this an ordinary resistor (see the module docstring).
            other = a if b == '0' else b
            middle = netlist.node(('port-resistor', cid))
            netlist.add('L', other, middle, SERIES_STUB_H)
            netlist.add('R', middle, '0', float(resistance))
        else:
            netlist.add('R', a, b, float(resistance))
    elif type_ == 'capacitor':
        netlist.add('C', a, b, lossy(quantity(c, 'c', positive=True), quantity(c, 'tand', nonneg=True)))
    elif type_ == 'inductor':
        inductance = lossy(quantity(c, 'l', positive=True), quantity(c, 'tand', nonneg=True))
        inductors[cid] = netlist.add('L', a, b, inductance)
    elif type_ == 'jj':
        cj = quantity(c, 'cj', nonneg=True)
        lj = PHI0 / (2 * math.pi * quantity(c, 'ic', positive=True))
        _claim_pair(a, b, cid, junction_pairs)
        name = netlist.add('Lj', a, b, float(lj))
        junctions.append({'name': name, 'id': cid, 'a': a, 'b': b, 'lj': lj})
        if cj > 0:
            netlist.add('C', a, b, float(cj))
    elif type_ == 'squid':
        _add_squid(netlist, c, a, b, junctions, junction_pairs)
    else:  # pragma: no cover - the catalog is exhaustive
        raise SchematicError(f'{cid}: cannot translate a {type_}', cid)


def _add_squid(netlist: _Netlist, c: dict, a: str, b: str, junctions: list[dict],
               junction_pairs: dict[frozenset, str]) -> None:
    """Append a SQUID's two ``Lj`` rows and its capacitance.

    The package cannot put two junctions between the same two nodes, so the second junction closes the loop through
    the loop inductance.
    """
    cid = c['id']
    ljs, cj = squid_junctions(c)
    loop_inductance = quantity(c, 'lloop', positive=True)
    if ljs:
        _claim_pair(a, b, cid, junction_pairs)
    for index, lj in enumerate(ljs):
        far = b
        if index == 1:
            far = netlist.node(('loop', cid))
            netlist.add('L', far, b, float(loop_inductance))
        name = netlist.add('Lj', a, far, float(lj))
        junctions.append({'name': name, 'id': cid, 'a': a, 'b': far, 'lj': lj})
    if cj > 0:
        netlist.add('C', a, b, float(cj))


def _claim_pair(a: str, b: str, cid: str, taken: dict[frozenset, str]) -> None:
    """Record junction `cid` between nodes `a` and `b`.

    JosephsonCircuits cannot combine two junctions between the same two nodes, so the error names both, for the user
    to fix.
    """
    pair = frozenset((a, b))
    if pair in taken:
        raise SchematicError(
            f'{taken[pair]} and {cid} are junctions in parallel between the same two nodes, which JosephsonCircuits '
            'cannot combine: put a small inductor (a loop inductance) in series with one of them, or use a SQUID', cid)
    taken[pair] = cid


def _add_mutual(c: dict, by_id: dict[str, dict], inductors: dict[str, str], add, warnings: list[str]) -> None:
    """Add a K row between the two inductors that `c` names, when both are in the netlist."""
    ids = []
    for key, label in (('l1', 'first'), ('l2', 'second')):
        target = c['params'].get(key, '').strip()
        if not target:
            raise SchematicError(f"{c['id']}: choose the {label} inductor", c['id'])
        if by_id.get(target, {}).get('type') != 'inductor':
            raise SchematicError(f"{c['id']}: {target} is not an inductor of this schematic", c['id'])
        ids.append(target)
    if ids[0] == ids[1]:
        raise SchematicError(f"{c['id']} couples {ids[0]} to itself; pick two different inductors", c['id'])
    coupling = quantity(c, 'k')
    if not -1 < coupling < 1:
        raise SchematicError(f"{c['id']} coupling coefficient must be between -1 and 1", c['id'])
    missing = [i for i in ids if i not in inductors]
    if missing:
        warnings.append(f"{c['id']} couples {' and '.join(ids)}, but {' and '.join(missing)} is not in the circuit, "
                        'so it was ignored')
        return
    add('K', inductors[ids[0]], inductors[ids[1]], float(coupling))
