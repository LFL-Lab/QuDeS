"""The JosephsonCircuits engine's element library: exactly what the package's netlist can express.

JosephsonCircuits.jl (parseinput.jl) reads ``P`` (port), ``I`` (current source), ``R``, ``C``, ``L``, ``K`` (mutual
inductance), ``Lj`` (Josephson junction) and ``NL``. ``NL`` is not implemented in the package, so it is not offered
here, and voltage sources are not supported. The library below is that list in the schematic's vocabulary.

``port``
    A ``P`` element with its impedance as the parallel ``R`` the package needs. The pump tones, the DC bias and the
    measured S-parameters all live on ports. The package parses its ``I`` element but never solves with it. The drive
    of a harmonic-balance run is a port current (a Norton source across the port), set in the harmonic-balance setup
    per pump tone and for the DC bias, so there is no separate current-source element.
``resistor``, ``capacitor``, ``inductor``
    ``R``, ``C`` and ``L``. The capacitor and the inductor take an optional loss tangent, which the package accepts as
    a complex value ``C / (1 + i tanδ)``.
``jj``
    ``Lj`` from the critical current, ``Lj = Φ0 / (2π Ic)``, with its capacitance as a ``C`` beside it.
``squid``
    Two ``Lj`` in parallel (asymmetry and flux set their critical currents) and their ``C``.
``mutual``
    ``K`` between two named inductors, with a coupling coefficient.

There are no transmission lines, CPW, microstrip or Touchstone blocks because the package has none. A distributed
element is an LC ladder drawn by hand.
"""
from __future__ import annotations

from typing import Any

from backend.services.schematic import common

ENGINE = 'jc'

CATEGORIES = ('Ports & wires', 'Lumped', 'Josephson', 'Coupling')

# Harmonic-balance setup. Frequencies are in GHz, pump power in dBm available from the port and DC bias in uA. Every
# value is text, read by the solver.
MAX_PUMPS = 2  # pump tones a setup may hold
HB_PUMP = {'freq': '4.75001', 'port': '1', 'power': '-100'}
HB_DEFAULT = {
    'signal': {'start': '4.5', 'stop': '5', 'points': '101'},
    'pumps': [dict(HB_PUMP)],
    'dc': {'port': '1', 'current': '0'},
    'npump': '12',
    'nmod': '6',
    # 'four' is the Kerr nonlinearity without DC. 'both' adds three-wave mixing and DC, for SNAILs and DC-biased
    # circuits.
    'mixing': 'four',
}
HB_MIXING = ('four', 'both')


def p(key: str, label: str, unit: str, default: str, **extra: Any) -> dict[str, Any]:
    """Return one parameter entry of the catalog; `unit` is its display unit and `default` its text."""
    return {'key': key, 'label': label, 'unit': unit, 'default': default, **extra}


COMPONENTS: dict[str, dict[str, Any]] = {
    'port': {
        'label': 'Port', 'category': 'Ports & wires', 'prefix': 'P', 'terminals': ['p'],
        'description': 'JosephsonCircuits port (P) with its impedance as the parallel resistor the package needs. '
                       'The S-parameters are reported between ports; pump tones and the DC bias are driven through a port.',
        'params': [p('num', 'Port number', '', '', kind='int'), p('z0', 'Impedance', 'ohm', '50')],
    },
    'ground': {
        'label': 'Ground', 'category': 'Ports & wires', 'prefix': 'GND', 'terminals': ['g'], 'params': [],
        'description': 'Ground (node 0). Every ground symbol is the same node.',
    },
    'node': {
        'label': 'Node', 'category': 'Ports & wires', 'prefix': 'N', 'terminals': ['n'], 'params': [],
        'description': 'A junction dot: wire any number of terminals to it.',
    },
    'resistor': {
        'label': 'Resistor', 'category': 'Lumped', 'prefix': 'R', 'terminals': ['1', '2'],
        'description': 'Resistor (R) between its two terminals.',
        'params': [p('r', 'Resistance', 'ohm', '50')],
    },
    'capacitor': {
        'label': 'Capacitor', 'category': 'Lumped', 'prefix': 'C', 'terminals': ['1', '2'],
        'description': 'Capacitor (C). A loss tangent makes its value complex, C / (1 + i tanδ), which the package supports.',
        'params': [p('c', 'Capacitance', 'fF', '100'), p('tand', 'Loss tangent', '', '0')],
    },
    'inductor': {
        'label': 'Inductor', 'category': 'Lumped', 'prefix': 'L', 'terminals': ['1', '2'],
        'description': 'Linear inductor (L). A loss tangent makes its value complex, L / (1 + i tanδ): a series resistance '
                       'ωL tanδ / (1 + tanδ²) at the loss tangent given.',
        'params': [p('l', 'Inductance', 'nH', '10'), p('tand', 'Loss tangent', '', '0')],
    },
    'jj': {
        'label': 'Josephson junction', 'category': 'Josephson', 'prefix': 'J', 'terminals': ['1', '2'],
        'description': 'Josephson junction (Lj), nonlinear: Lj = Φ0 / (2π Ic) / cos φ. Its capacitance Cj is a C beside '
                       'it (0 leaves the bare Lj).',
        'params': [p('ic', 'Critical current Ic', 'nA', '30'), p('cj', 'Capacitance Cj', 'fF', '2')],
    },
    'squid': {
        'label': 'SQUID', 'category': 'Josephson', 'prefix': 'S', 'terminals': ['1', '2'],
        'description': 'Two junctions in a loop (two Lj) with asymmetry d = (Ic2 - Ic1) / (Ic1 + Ic2). The flux scales '
                       'both critical currents by Ic(Φ) / Ic_sum = √(cos²(πΦ/Φ0) + d² sin²(πΦ/Φ0)): the loop is taken '
                       'as small, so the flux enters only through the effective critical current. The package cannot put '
                       'two Lj between the same two nodes, so the loop is closed through its (small) inductance, in series '
                       'with the second junction.',
        'params': [p('ic', 'Ic of both junctions (sum)', 'nA', '60'), p('asym', 'Asymmetry d', '', '0'),
                   p('flux', 'Flux Φ/Φ0', '', '0'), p('cj', 'Capacitance Cj', 'fF', '4'),
                   p('lloop', 'Loop inductance', 'pH', '1')],
    },
    'mutual': {
        'label': 'Mutual inductance', 'category': 'Coupling', 'prefix': 'K', 'terminals': [],
        'description': 'Mutual inductance (K) between two inductors of the sheet, given by the coupling coefficient k '
                       '(M = k √(L1 L2)). It has no terminals: pick the two inductors below.',
        'params': [p('l1', 'First inductor', '', '', kind='component', of=['inductor']),
                   p('l2', 'Second inductor', '', '', kind='component', of=['inductor']),
                   p('k', 'Coupling coefficient k', '', '0.1')],
    },
}

NODE_TYPES = ('ground', 'node')
JUNCTIONS = ('jj', 'squid')
# Types with no terminals: they refer to other components by name.
COUPLINGS = ('mutual',)


def terminals_of(type_: str, params: dict[str, Any]) -> list[str]:  # noqa: ARG001  # pylint: disable=unused-argument
    """Return the terminal names of a component type; no type of this engine depends on its parameters."""
    return list(COMPONENTS[type_]['terminals'])


def public() -> dict[str, Any]:
    """Return what GET /jc/catalog sends: the library without internals and the default harmonic-balance setup."""
    return {
        'engine': ENGINE,
        'categories': list(CATEGORIES),
        'components': common.public_components(COMPONENTS, COMPONENTS),
        'hb': HB_DEFAULT,
    }
