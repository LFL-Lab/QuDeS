"""The scikit-rf engine's element library: what can be drawn, its terminals and its parameters.

It follows what scikit-rf provides, and nothing from JosephsonCircuits: the lumped elements and terminations of
``skrf.media.Media``, its line media (coaxial, rectangular / circular waveguide, free space, distributed circuit,
defined-loss line, CPW, microstrip), the couplers and hybrids of ``skrf.media.device``, and Touchstone N-ports.
The frontend draws the symbols (its own table, keyed by the same type names and terminal names); the backend owns
everything electrical. Parameters are text (``"10nH"``, ``"4"``) read by ``units.parse_quantity`` in the parameter's
display unit, so a bare number means that unit.

Terminals are named in the order the circuit solver uses them. Two-terminal elements are *series* elements between
their two terminals; a "shunt" element is simply one whose second terminal goes to ground. That is why scikit-rf's
shunt_resistor / shunt_capacitor / shunt_inductor have no entries of their own, and why the series impedance and the
admittance of an element (``series_z`` / ``shunt_y``) are the one generic two-terminal element in two spellings.
"""
from __future__ import annotations

from typing import Any

from backend.services.schematic import common

ENGINE = 'skrf'

CATEGORIES = ('Ports & wires', 'Terminations', 'Lumped', 'Josephson', 'Networks', 'Lines', 'Couplers', 'Blocks')

SUBSTRATE_PARAMS = [
    {'key': 'h', 'label': 'Substrate height', 'unit': 'um', 'default': '500'},
    {'key': 'eps_r', 'label': 'Relative permittivity', 'unit': '', 'default': '11.45'},
    {'key': 't', 'label': 'Metal thickness', 'unit': 'nm', 'default': '200'},
    {'key': 'tand', 'label': 'Loss tangent', 'unit': '', 'default': '1e-7'},
]

# The default sweep. start and stop are in GHz. by is 'points' (how many) or 'step' (the spacing in MHz of a linear
# sweep, with as many points as fit from the start and the last at or below the stop). solver is 'hybrid' (node by
# node, with scikit-rf's Circuit for a part that has no admittance) or 'circuit' (scikit-rf's Circuit alone). mode is
# 'single' (one pass) or 'auto' (a second pass round the resonances found, see refine.py). The windows round a
# resolved line, from auto-refine or picked on the plot, are refine_width linewidths wide with points refine_step Hz
# apart. The sweep's refinement windows ('windows': [{center GHz, span MHz, points}]) are kept beside these keys
# (document.normalize).
SWEEP_DEFAULT = {'start': '1', 'stop': '10', 'points': '10001', 'scale': 'linear', 'solver': 'hybrid', 'by': 'points',
                 'step': '0.9', 'mode': 'single', 'refine_step': '200', 'refine_width': '20'}
SWEEP_BY = ('points', 'step')
SOLVERS = ('hybrid', 'circuit')

# Ports of one Touchstone block. Many-port blocks, such as a set of coupled lines, need dozens.
MAX_BLOCK_PORTS = 64
MAX_SPLITTER_PORTS = 16
_MIN_BLOCK_PORTS = 1
_MIN_SPLITTER_PORTS = 3


def p(key: str, label: str, unit: str, default: str, **extra: Any) -> dict[str, Any]:
    """Return a parameter definition; `extra` adds keys such as ``kind``, ``min`` or ``options``."""
    return {'key': key, 'label': label, 'unit': unit, 'default': default, **extra}


Z0 = p('z0', 'Impedance', 'ohm', '50')
LENGTH_UM = p('length', 'Length', 'um', '1000')
LENGTH_MM = p('length', 'Length', 'mm', '10')
EPS_EFF = p('eps_eff', 'Effective permittivity', '', '1')
MODE_TYPE = {'key': 'mode_type', 'label': 'Mode type', 'unit': '', 'default': 'te', 'kind': 'choice',
             'options': [{'value': 'te', 'label': 'TE'}, {'value': 'tm', 'label': 'TM'}]}

COMPONENTS: dict[str, dict[str, Any]] = {
    # ---------------------------------------------------------------- ports & wires
    'port': {
        'label': 'Port', 'category': 'Ports & wires', 'prefix': 'P', 'terminals': ['p'],
        'description': 'External port: S-parameters are reported between the ports, referred to their impedance.',
        'params': [p('num', 'Port number', '', '', kind='int'), Z0],
    },
    'ground': {
        'label': 'Ground', 'category': 'Ports & wires', 'prefix': 'GND', 'terminals': ['g'], 'params': [],
        'description': 'Ground. Every ground symbol is the same node.',
    },
    'node': {
        'label': 'Node', 'category': 'Ports & wires', 'prefix': 'N', 'terminals': ['n'], 'params': [],
        'description': 'A junction dot: wire any number of terminals to it.',
    },
    # ---------------------------------------------------------------- terminations (one terminal)
    'open': {
        'label': 'Open', 'category': 'Terminations', 'prefix': 'OC', 'terminals': ['o'], 'params': [],
        'description': 'An explicit open circuit (reflection +1). A terminal left unwired is treated as open too, with a warning.',
    },
    'short': {
        'label': 'Short', 'category': 'Terminations', 'prefix': 'SC', 'terminals': ['s'], 'params': [],
        'description': 'A short circuit (reflection -1): the terminal is tied to ground through the media short.',
    },
    'match': {
        'label': 'Match', 'category': 'Terminations', 'prefix': 'M', 'terminals': ['m'],
        'description': 'A perfectly matched load: it absorbs everything, so it is a resistor of its impedance to ground.',
        'params': [Z0],
    },
    'load': {
        'label': 'Load', 'category': 'Terminations', 'prefix': 'LD', 'terminals': ['l'],
        'description': 'A load given by its reflection coefficient Γ0 (a number, or complex such as 0.3+0.4j) in the stated impedance.',
        'params': [p('gamma', 'Reflection Γ0', '', '0.5', kind='complex'), Z0],
    },
    'delay_open': {
        'label': 'Delayed open', 'category': 'Terminations', 'prefix': 'DO', 'terminals': ['t'],
        'description': 'A lossless line of the given length ending in an open circuit.',
        'params': [Z0, LENGTH_UM, EPS_EFF],
    },
    'delay_short': {
        'label': 'Delayed short', 'category': 'Terminations', 'prefix': 'DS', 'terminals': ['t'],
        'description': 'A lossless line of the given length ending in a short circuit.',
        'params': [Z0, LENGTH_UM, EPS_EFF],
    },
    'delay_load': {
        'label': 'Delayed load', 'category': 'Terminations', 'prefix': 'DL', 'terminals': ['t'],
        'description': 'A lossless line of the given length ending in a load of reflection coefficient Γ0.',
        'params': [Z0, LENGTH_UM, EPS_EFF, p('gamma', 'Reflection Γ0', '', '0.5', kind='complex')],
    },
    # ---------------------------------------------------------------- lumped (series between the terminals)
    'resistor': {
        'label': 'Resistor', 'category': 'Lumped', 'prefix': 'R', 'terminals': ['1', '2'],
        'description': 'Ideal resistor between its two terminals.',
        'params': [p('r', 'Resistance', 'ohm', '50')],
    },
    'capacitor': {
        'label': 'Capacitor', 'category': 'Lumped', 'prefix': 'C', 'terminals': ['1', '2'],
        'description': 'Ideal capacitor, optionally with a loss tangent.',
        'params': [p('c', 'Capacitance', 'fF', '100'), p('tand', 'Loss tangent', '', '0')],
    },
    'inductor': {
        'label': 'Inductor', 'category': 'Lumped', 'prefix': 'L', 'terminals': ['1', '2'],
        'description': 'Ideal inductor, optionally with a series resistance.',
        'params': [p('l', 'Inductance', 'nH', '10'), p('rs', 'Series resistance', 'ohm', '0')],
    },
    'capacitor_q': {
        'label': 'Capacitor (Q)', 'category': 'Lumped', 'prefix': 'CQ', 'terminals': ['1', '2'],
        'description': 'Capacitor with a finite quality factor: a parallel resistor Q / (ω0 C) with ω0 = 2π f0, so the Q is '
                       'exactly the given value at f0 (scikit-rf capacitor_q).',
        'params': [p('c', 'Capacitance', 'fF', '100'), p('f0', 'Frequency of Q', 'GHz', '5'), p('q', 'Quality factor Q', '', '100')],
    },
    'inductor_q': {
        'label': 'Inductor (Q)', 'category': 'Lumped', 'prefix': 'LQ', 'terminals': ['1', '2'],
        'description': 'Inductor with a finite quality factor at f0, with a skin-effect series resistance and a DC resistance '
                       '(scikit-rf inductor_q; 5 % of the loss at f0 is the DC resistance unless one is given).',
        'params': [p('l', 'Inductance', 'nH', '10'), p('f0', 'Frequency of Q', 'GHz', '5'), p('q', 'Quality factor Q', '', '100'),
                   p('rdc', 'DC resistance (0 = automatic)', 'ohm', '0')],
    },
    'series_z': {
        'label': 'Impedance Z', 'category': 'Lumped', 'prefix': 'Z', 'terminals': ['1', '2'],
        'description': 'A generic impedance Z = R + jX between its terminals, constant over the sweep.',
        'params': [p('r', 'Resistance R', 'ohm', '50'), p('x', 'Reactance X', 'ohm', '0')],
    },
    'shunt_y': {
        'label': 'Admittance Y', 'category': 'Lumped', 'prefix': 'Y', 'terminals': ['1', '2'],
        'description': 'A generic admittance Y = G + jB between its terminals, constant over the sweep. Ground one terminal '
                       'for a shunt admittance.',
        'params': [p('g', 'Conductance G', 'S', '0.02'), p('b', 'Susceptance B', 'S', '0')],
    },
    # ---------------------------------------------------------------- Josephson (linearized)
    'jj': {
        'label': 'Josephson junction', 'category': 'Josephson', 'prefix': 'J', 'terminals': ['1', '2'],
        'description': 'Linearized Josephson junction: the Josephson inductance Lj = Φ0 / (2π Ic) in parallel with '
                       'its capacitance Cj. Valid at weak drive; it has no nonlinearity.',
        'params': [p('ic', 'Critical current Ic', 'nA', '30'), p('cj', 'Capacitance Cj', 'fF', '2')],
    },
    'squid': {
        'label': 'SQUID', 'category': 'Josephson', 'prefix': 'S', 'terminals': ['1', '2'],
        'description': 'Two junctions in a loop, linearized: Lj(Φ) = Φ0 / (2π Ic(Φ)) with '
                       'Ic(Φ) = Ic_sum √(cos²(πΦ/Φ0) + d² sin²(πΦ/Φ0)), in parallel with Cj.',
        'params': [p('ic', 'Ic of both junctions (sum)', 'nA', '60'), p('asym', 'Asymmetry d', '', '0'),
                   p('flux', 'Flux Φ/Φ0', '', '0'), p('cj', 'Capacitance Cj', 'fF', '4')],
    },
    # ---------------------------------------------------------------- two- and three-port networks
    'thru': {
        'label': 'Thru', 'category': 'Networks', 'prefix': 'TH', 'terminals': ['1', '2'], 'params': [],
        'description': 'A matched line of zero length: an ideal connection between its two terminals.',
    },
    'tee': {
        'label': 'Tee', 'category': 'Networks', 'prefix': 'T', 'terminals': ['1', '2', '3'], 'params': [],
        'description': 'Ideal lossless three-way tee (an N-way splitter with N = 3).',
    },
    'splitter': {
        'label': 'Splitter', 'category': 'Networks', 'prefix': 'SP', 'terminals': ['1', '2', '3'], 'terminals_from': 'n',
        'description': 'Ideal lossless N-way splitter. For N > 2 it is not matched (S_ii = (2 - N) / N).',
        'params': [p('n', 'Ports', '', '4', kind='int', min=3, max=MAX_SPLITTER_PORTS)],
    },
    'attenuator': {
        'label': 'Attenuator', 'category': 'Networks', 'prefix': 'AT', 'terminals': ['1', '2'],
        'description': 'Ideal matched attenuator: S21 = S12 = the given loss, S11 = S22 = 0, followed by a lossless line of '
                       'the given length.',
        'params': [p('s21', 'Insertion S21', 'dB', '-3'), p('length', 'Length', 'um', '0'), EPS_EFF],
    },
    'isolator': {
        'label': 'Isolator', 'category': 'Networks', 'prefix': 'ISO', 'terminals': ['1', '2'],
        'description': 'Ideal matched isolator: signal passes from the source terminal to the other one and not back.',
        'params': [{'key': 'source', 'label': 'Passes from terminal', 'unit': '', 'default': '1', 'kind': 'choice',
                    'options': [{'value': '1', 'label': '1 → 2'}, {'value': '2', 'label': '2 → 1'}]}],
    },
    'impedance_mismatch': {
        'label': 'Impedance step', 'category': 'Networks', 'prefix': 'ZS', 'terminals': ['1', '2'],
        'description': 'The interface between a line of impedance z1 (terminal 1) and one of impedance z2 (terminal 2), no length.',
        'params': [p('z1', 'Impedance z1', 'ohm', '50'), p('z2', 'Impedance z2', 'ohm', '100')],
    },
    'lossless_mismatch': {
        'label': 'Lossless mismatch', 'category': 'Networks', 'prefix': 'MM', 'terminals': ['1', '2'],
        'description': 'A lossless symmetric two-port given by its return loss: |S11| = |S22| = 10^(S11/20), |S21|² = 1 - |S11|².',
        'params': [p('s11', 'Return loss S11', 'dB', '-10')],
    },
    # ---------------------------------------------------------------- distributed
    'tline': {
        'label': 'Transmission line', 'category': 'Lines', 'prefix': 'TL', 'terminals': ['1', '2'],
        'description': 'Ideal TEM line given by its impedance, length and effective permittivity.',
        'params': [Z0, LENGTH_UM, p('eps_eff', 'Effective permittivity', '', '6.2'), p('loss', 'Loss', 'dB/m', '0')],
    },
    'cpw': {
        'label': 'CPW line', 'category': 'Lines', 'prefix': 'CPW', 'terminals': ['1', '2'],
        'description': 'Coplanar waveguide on the schematic\'s substrate (conformal-mapping model; superconducting '
                       'metal, so lossless apart from the substrate loss tangent).',
        'params': [p('w', 'Center width', 'um', '10'), p('s', 'Gap', 'um', '6'), LENGTH_UM],
    },
    'mline': {
        'label': 'Microstrip line', 'category': 'Lines', 'prefix': 'ML', 'terminals': ['1', '2'],
        'description': 'Microstrip on the schematic\'s substrate (Hammerstad-Jensen with Kirschning-Jansen dispersion).',
        'params': [p('w', 'Width', 'um', '300'), LENGTH_UM],
    },
    'coax': {
        'label': 'Coaxial line', 'category': 'Lines', 'prefix': 'CX', 'terminals': ['1', '2'],
        'description': 'Coaxial cable (scikit-rf Coaxial, Schelkunoff model): Z0 = 60 / √εr · ln(Dout / Dint) at low loss, '
                       'with conductor and dielectric loss.',
        'params': [p('dint', 'Inner diameter', 'mm', '0.91'), p('dout', 'Outer diameter', 'mm', '2.95'),
                   p('er', 'Relative permittivity', '', '2.1'), p('tand', 'Loss tangent', '', '0'),
                   p('sigma', 'Conductivity', 'S/m', '58e6'), LENGTH_MM],
    },
    'rect_wg': {
        'label': 'Rectangular waveguide', 'category': 'Lines', 'prefix': 'WG', 'terminals': ['1', '2'],
        'description': 'Rectangular waveguide mode TE/TM(m, n) of a × b (scikit-rf RectangularWaveguide): cutoff '
                       'fc = c / (2 √εr) · √((m/a)² + (n/b)²); below it the wave is evanescent.',
        'params': [p('a', 'Width a', 'mm', '22.86'), p('b', 'Height b', 'mm', '10.16'), p('er', 'Relative permittivity', '', '1'),
                   MODE_TYPE, p('m', 'Mode index m', '', '1', kind='int'), p('n', 'Mode index n', '', '0', kind='int'),
                   p('sigma', 'Wall conductivity', 'S/m', '58e6'), LENGTH_MM],
    },
    'circ_wg': {
        'label': 'Circular waveguide', 'category': 'Lines', 'prefix': 'CW', 'terminals': ['1', '2'],
        'description': 'Circular waveguide mode TE/TM(m, n) of radius r (scikit-rf CircularWaveguide): cutoff '
                       'fc = χ c / (2π r √εr), χ the n-th zero of J_m (TM) or J_m\' (TE).',
        'params': [p('r', 'Radius', 'mm', '5'), p('er', 'Relative permittivity', '', '1'), MODE_TYPE,
                   p('m', 'Mode index m', '', '1', kind='int'), p('n', 'Mode index n', '', '1', kind='int'),
                   p('sigma', 'Wall conductivity', 'S/m', '58e6'), LENGTH_MM],
    },
    'freespace': {
        'label': 'Free space', 'category': 'Lines', 'prefix': 'FS', 'terminals': ['1', '2'],
        'description': 'A plane wave in a homogeneous medium (scikit-rf Freespace): Z0 = 376.73 Ω √(μr / εr).',
        'params': [p('er', 'Relative permittivity', '', '1'), p('ur', 'Relative permeability', '', '1'),
                   p('tand', 'Loss tangent', '', '0'), LENGTH_MM],
    },
    'distributed': {
        'label': 'Distributed circuit', 'category': 'Lines', 'prefix': 'DC', 'terminals': ['1', '2'],
        'description': 'A line given by its per-length resistance, inductance, conductance and capacitance '
                       '(scikit-rf DistributedCircuit): γ = √((R + jωL)(G + jωC)), Z0 = √((R + jωL) / (G + jωC)).',
        'params': [p('r', 'R per length', 'ohm/m', '0'), p('l', 'L per length', 'nH/m', '280'), p('g', 'G per length', 'S/m', '0'),
                   p('c', 'C per length', 'pF/m', '90'), LENGTH_MM],
    },
    'defined_line': {
        'label': 'Defined-loss line', 'category': 'Lines', 'prefix': 'DL', 'terminals': ['1', '2'],
        'description': 'A line given by its conductor loss A (dB/m at the reference frequency, growing as √f), permittivity, '
                       'loss tangent and nominal impedance (scikit-rf DefinedAEpTandZ0).',
        'params': [p('a', 'Conductor loss A', 'dB/m', '0'), p('f_a', 'Frequency of A', 'GHz', '1'),
                   p('er', 'Relative permittivity', '', '1'), p('tand', 'Loss tangent', '', '0'), Z0, LENGTH_MM],
    },
    # ---------------------------------------------------------------- couplers and hybrids (four ports)
    'hybrid': {
        'label': 'Hybrid (3 dB)', 'category': 'Couplers', 'prefix': 'HY', 'terminals': ['1', '2', '3', '4'],
        'description': 'Matched 3 dB coupler (scikit-rf Hybrid). Terminal 1 splits equally to 2 (transmit) and 3 (coupled); '
                       '4 is isolated from 1. The transmit phase and the phase difference of the coupled arm are set below; '
                       'the coupler is lossless only for a difference of ±90°.',
        'params': [p('t_phase', 'Transmit phase', 'deg', '180'), p('phase_diff', 'Coupled phase difference', 'deg', '90')],
    },
    'quad_hybrid': {
        'label': 'Quadrature hybrid', 'category': 'Couplers', 'prefix': 'QH', 'terminals': ['1', '2', '3', '4'],
        'description': '3 dB coupler with 90° between the transmit and coupled arms (scikit-rf QuadratureHybrid).',
        'params': [p('t_phase', 'Transmit phase', 'deg', '0')],
    },
    'hybrid180': {
        'label': '180° hybrid', 'category': 'Couplers', 'prefix': 'H180', 'terminals': ['1', '2', '3', '4'], 'params': [],
        'description': '180° hybrid (rat race, scikit-rf Hybrid180): sum and difference ports. Terminals 1 and 4 each split '
                       'to 2 and 3, in phase from one and out of phase from the other.',
    },
    'coupler': {
        'label': 'Coupler', 'category': 'Couplers', 'prefix': 'CP', 'terminals': ['1', '2', '3', '4'],
        'description': 'Matched symmetric directional coupler (scikit-rf MatchedSymmetricCoupler): input 1, transmit 2, '
                       'coupled 3, isolated 4. |S31| = the coupling, |S21|² = 1 - |S31|².',
        'params': [p('coupling', 'Coupling', 'dB', '-10'), p('t_phase', 'Transmit phase', 'deg', '0'),
                   p('phase_diff', 'Coupled phase difference', 'deg', '-90')],
    },
    'dual_coupler': {
        'label': 'Dual coupler', 'category': 'Couplers', 'prefix': 'DCP', 'terminals': ['1', '2', '3', '4'],
        'description': 'Two directional couplers back to back (scikit-rf DualCoupler): ports 1 / 2 are the insertion ports '
                       'of coupler 1 / 2, ports 3 / 4 their coupled ports.',
        'params': [p('c1', 'Coupling of coupler 1', 'dB', '-3'), p('c2', 'Coupling of coupler 2', 'dB', '-3')],
    },
    # ---------------------------------------------------------------- blocks
    'touchstone': {
        'label': 'Touchstone block', 'category': 'Blocks', 'prefix': 'X', 'terminals': ['1', '2'],
        'terminals_from': 'nports',
        'description': 'An N-port measured or simulated elsewhere (for example a Palace or Ansys result) loaded from '
                       '.sNp, interpolated onto the sweep. The sweep has to lie inside the file\'s frequency range.',
        'params': [p('path', 'File', '', '', kind='path'), p('nports', 'Ports', '', '2', kind='int', readonly=True)],
    },
}

# Elements that are one terminal and nothing else: the circuit sees them as a one-port on that node.
TERMINATIONS = ('open', 'short', 'match', 'load', 'delay_open', 'delay_short', 'delay_load')
# Types that are not electrical elements: they only name a node.
NODE_TYPES = ('ground', 'node')
JUNCTIONS = ('jj', 'squid')
LINES = ('tline', 'cpw', 'mline', 'coax', 'rect_wg', 'circ_wg', 'freespace', 'distributed', 'defined_line')
PLANAR = ('cpw', 'mline')  # lines that need the schematic's substrate


def terminals_of(type_: str, params: dict[str, Any]) -> list[str]:
    """Return the terminal names of a component of type `type_` with these parameters.

    A Touchstone block or a splitter takes its number of terminals from a parameter, clamped to the allowed range.
    Every other type has a fixed list.
    """
    definition = COMPONENTS[type_]
    if not definition.get('terminals_from'):
        return list(definition['terminals'])
    try:
        count = int(float(params.get(definition['terminals_from'], len(definition['terminals']))))
    except (TypeError, ValueError):
        count = len(definition['terminals'])
    if type_ == 'touchstone':
        low, top = _MIN_BLOCK_PORTS, MAX_BLOCK_PORTS
    else:
        low, top = _MIN_SPLITTER_PORTS, MAX_SPLITTER_PORTS
    return [str(i + 1) for i in range(max(low, min(count, top)))]


def public() -> dict[str, Any]:
    """What GET /skrf/catalog sends: the library without internals."""
    return {
        'engine': ENGINE,
        'categories': list(CATEGORIES),
        'components': common.public_components(COMPONENTS, COMPONENTS),
        'substrate': SUBSTRATE_PARAMS,
        'sweep': SWEEP_DEFAULT,
    }
