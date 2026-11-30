"""The scqubits engine's element library: exactly what scqubits 4.3 can quantize or combine.

Three kinds of content share one sheet.

Netlist parts
    ``capacitor``, ``inductor``, ``jj``, ``jj2``, ``jjn``, ``jjs`` and ``ml``, with ``ground`` and ``node``. They are
    the branches scqubits' ``Circuit`` reads from its YAML description (``C``, ``L``, ``JJ``, ``JJn``, ``JJs``,
    ``ML``). A connected group of them is one ``Circuit``, called an island. Values are energies in GHz
    (``EC = e²/2C``, ``EL = Φ0²/(4π² L)``, ``EJ = Φ0 Ic / 2π``). A suffix converts a physical value with scqubits' own
    helper (``10fF``, ``2nH``, ``30nA``, also ``Hz``, ``J`` or ``eV``).
Subsystem blocks
    The predefined qubits and oscillators with every constructor parameter. Each has one terminal, the link a
    coupling is wired to.
Couplings and settings
    Couplings between two subsystems (``HilbertSpace`` ``InteractionTerm`` or ``InteractionTermStr``), and the
    optional ``circuit`` settings part of an island (``truncated_dim``, bases, cutoffs, hierarchy).

The defaults here are scqubits' own (``default_params()``); the unit tests compare them with the library.
"""
from __future__ import annotations

from typing import Any

from backend.services.schematic import common

ENGINE = 'scq'

CATEGORIES = ('Ports & wires', 'Circuit parts', 'Qubits & resonators', 'Coupling', 'Setup')

NETLIST_TYPES = ('capacitor', 'inductor', 'jj', 'jj2', 'jjn', 'jjs')
NODE_TYPES = ('ground', 'node')
BLOCK_TYPES = ('transmon', 'tunable_transmon', 'fluxonium', 'flux_qubit', 'zeropi', 'full_zeropi', 'cos2phi',
               'generic_qubit', 'oscillator', 'kerr_oscillator')


def p(key: str, label: str, unit: str, default: str, **extra: Any) -> dict[str, Any]:
    """Return one parameter entry of the catalog.

    Parameters
    ----------
    key, label, unit, default : str
        The parameter's key, its label, its display unit and its default text.
    **extra
        Optional fields. ``type`` is ``'float'`` (the default), ``'int'`` or ``'optfloat'`` (blank allowed). ``lo``
        and ``hi`` bound the value and ``positive`` requires it to be > 0. ``kind`` is the properties-panel widget:
        ``'choice'`` with ``options``, or ``'component'`` with ``of``. ``quant`` (``'EC'``, ``'EL'`` or ``'EJ'``)
        says which scqubits energy a physical suffix such as 10fF converts to.
    """
    return {'key': key, 'label': label, 'unit': unit, 'default': default, **extra}


def yesno(key: str, label: str, default: str = 'no') -> dict[str, Any]:
    """Return a yes/no choice parameter."""
    return p(key, label, '', default, kind='choice', options=[{'value': 'no', 'label': 'No'}, {'value': 'yes', 'label': 'Yes'}])


def tdim(default: str, hi: int = 200) -> dict[str, Any]:
    """Return the ``truncated_dim`` parameter, a whole number from 1 to `hi`."""
    return p('truncated_dim', 'Truncated dimension', '', default, type='int', lo=1, hi=hi)


# ------------------------------------------------------------------ noise channels

T_KELVIN = p('T', 'Temperature', 'K', '0.015', positive=True)
CHANNELS: dict[str, dict[str, Any]] = {
    't1_capacitive': {'label': 'T1, dielectric loss (capacitive)', 'kind': 't1',
                      'params': [p('Q_cap', 'Q capacitive (blank: scqubits default)', '', '', type='optfloat'), T_KELVIN]},
    't1_charge_impedance': {'label': 'T1, charge line impedance', 'kind': 't1', 'params': [p('Z', 'Line impedance', 'ohm', '50', positive=True), T_KELVIN]},
    't1_flux_bias_line': {'label': 'T1, flux bias line', 'kind': 't1',
                          'params': [p('M', 'Mutual inductance M', 'Φ0/A', '400', positive=True), p('Z', 'Line impedance', 'ohm', '50', positive=True), T_KELVIN]},
    't1_inductive': {'label': 'T1, inductive loss', 'kind': 't1', 'params': [p('Q_ind', 'Q inductive (blank: scqubits default)', '', '', type='optfloat'), T_KELVIN]},
    't1_quasiparticle_tunneling': {'label': 'T1, quasiparticle tunneling', 'kind': 't1',
                                   'params': [p('Y_qp', 'Admittance Y_qp (blank: scqubits default)', '', '', type='optfloat'),
                                              p('x_qp', 'Quasiparticle density x_qp', '', '3e-6', positive=True),
                                              p('Delta', 'Gap Δ', 'eV', '3.4e-4', positive=True), T_KELVIN]},
    't1_purcell': {'label': 'T1, Purcell (shunt capacitor loss)', 'kind': 't1',
                   'params': [p('Q_cap', 'Q capacitive (blank: scqubits default)', '', '', type='optfloat'), T_KELVIN]},
    'tphi_1_over_f_flux': {'label': 'Tφ, 1/f flux noise', 'kind': 'tphi', 'params': [p('A_noise', 'Flux noise amplitude A', 'Φ0', '1e-6', positive=True)]},
    'tphi_1_over_f_cc': {'label': 'Tφ, 1/f critical-current noise', 'kind': 'tphi', 'params': [p('A_noise', 'Critical-current noise A', 'Ic', '1e-7', positive=True)]},
    'tphi_1_over_f_ng': {'label': 'Tφ, 1/f charge noise', 'kind': 'tphi', 'params': [p('A_noise', 'Charge noise amplitude A', 'e', '1e-4', positive=True)]},
    'tphi_1_over_f_cc1': {'label': 'Tφ, 1/f critical-current noise, junction 1', 'kind': 'tphi', 'params': [p('A_noise', 'Critical-current noise A', 'Ic', '1e-7', positive=True)]},
    'tphi_1_over_f_cc2': {'label': 'Tφ, 1/f critical-current noise, junction 2', 'kind': 'tphi', 'params': [p('A_noise', 'Critical-current noise A', 'Ic', '1e-7', positive=True)]},
    'tphi_1_over_f_cc3': {'label': 'Tφ, 1/f critical-current noise, junction 3', 'kind': 'tphi', 'params': [p('A_noise', 'Critical-current noise A', 'Ic', '1e-7', positive=True)]},
}
# Channels a Circuit generates (generate_noise_methods), by name without the per-branch index. Each exists only when
# the circuit has the matching branches: flux noise needs an external flux, charge noise an offset charge, and so on.
CIRCUIT_CHANNELS = ('t1_capacitive', 't1_inductive', 't1_charge_impedance', 't1_flux_bias_line', 't1_quasiparticle_tunneling',
                    'tphi_1_over_f_cc', 'tphi_1_over_f_flux', 'tphi_1_over_f_ng')

# ------------------------------------------------------------------ subsystem blocks
# Grid of ZeroPi and FullZeroPi: Grid1d(min, max, points) of the φ variable. The default -6π..6π follows scqubits'
# documentation.
GRID = [p('grid_min', 'φ grid minimum', 'rad', '-18.84955592153876'), p('grid_max', 'φ grid maximum', 'rad', '18.84955592153876'),
        p('grid_pts', 'φ grid points', '', '200', type='int', lo=10, hi=2000)]
ECS = p('ECS', 'Shunt charging energy ECS (blank: from EC)', 'GHz', '', type='optfloat', positive=True)


def op(name: str, label: str) -> dict[str, str]:
    """Return an operator entry: the scqubits method `name` and the `label` the page shows."""
    return {'name': name, 'label': label}


TRANSMON_OPS = [op('n_operator', 'n (charge)'), op('cos_phi_operator', 'cos φ'), op('sin_phi_operator', 'sin φ'),
                op('exp_i_phi_operator', 'exp(iφ)')]
OSC_OPS = [op('creation_operator', 'a† (creation)'), op('annihilation_operator', 'a (annihilation)'),
           op('a_plus_adag', 'a + a†'), op('n_operator', 'n (charge)'), op('phi_operator', 'φ (flux)')]

SUBSYSTEMS: dict[str, dict[str, Any]] = {
    'transmon': {
        'label': 'Transmon', 'abbr': 'TM', 'cls': 'Transmon', 'wave': 'phi1d', 'prefix': 'Q',
        'description': 'Transmon (scqubits Transmon): H = 4EC (n - ng)² - EJ cos φ, in the charge basis n = -ncut..ncut.',
        'params': [p('EJ', 'Josephson energy EJ', 'GHz', '15.0', positive=True), p('EC', 'Charging energy EC', 'GHz', '0.3', positive=True),
                   p('ng', 'Offset charge ng', '2e', '0.0'), p('ncut', 'Charge cutoff ncut', '', '30', type='int', lo=1, hi=2000), tdim('10')],
        'operators': TRANSMON_OPS, 'noise': ['tphi_1_over_f_cc', 'tphi_1_over_f_ng', 't1_capacitive', 't1_charge_impedance'],
        'sweepable': ['EJ', 'EC', 'ng'], 'dispersion': ['ng'],
    },
    'tunable_transmon': {
        'label': 'Tunable transmon', 'abbr': 'TT', 'cls': 'TunableTransmon', 'wave': 'phi1d', 'prefix': 'Q',
        'description': 'Flux-tunable transmon (scqubits TunableTransmon): EJ(Φ) = EJmax √(cos²(πΦ) + d² sin²(πΦ)), with d the junction asymmetry.',
        'params': [p('EJmax', 'Maximum Josephson energy EJmax', 'GHz', '20.0', positive=True), p('EC', 'Charging energy EC', 'GHz', '0.3', positive=True),
                   p('d', 'Junction asymmetry d', '', '0.01', lo=0.0, hi=1.0), p('flux', 'External flux Φ/Φ0', 'Φ0', '0.0'),
                   p('ng', 'Offset charge ng', '2e', '0.0'), p('ncut', 'Charge cutoff ncut', '', '30', type='int', lo=1, hi=2000), tdim('10')],
        'operators': TRANSMON_OPS,
        'noise': ['tphi_1_over_f_flux', 'tphi_1_over_f_cc', 'tphi_1_over_f_ng', 't1_capacitive', 't1_flux_bias_line', 't1_charge_impedance'],
        'sweepable': ['EJmax', 'EC', 'd', 'flux', 'ng'], 'dispersion': ['ng', 'flux'],
    },
    'fluxonium': {
        'label': 'Fluxonium', 'abbr': 'FX', 'cls': 'Fluxonium', 'wave': 'phi1d', 'prefix': 'Q',
        'description': 'Fluxonium (scqubits Fluxonium): H = 4EC n² + ½EL φ² - EJ cos(φ - 2π Φ/Φ0), diagonalized in a harmonic-oscillator basis.',
        'params': [p('EJ', 'Josephson energy EJ', 'GHz', '8.9', positive=True), p('EC', 'Charging energy EC', 'GHz', '2.5', positive=True),
                   p('EL', 'Inductive energy EL', 'GHz', '0.5', positive=True), p('flux', 'External flux Φ/Φ0', 'Φ0', '0.0'),
                   p('cutoff', 'Oscillator basis size', '', '110', type='int', lo=2, hi=5000), tdim('10')],
        'operators': [op('n_operator', 'n (charge)'), op('phi_operator', 'φ'), op('cos_phi_operator', 'cos φ'), op('sin_phi_operator', 'sin φ'),
                      op('exp_i_phi_operator', 'exp(iφ)')],
        'noise': ['tphi_1_over_f_cc', 'tphi_1_over_f_flux', 't1_capacitive', 't1_charge_impedance', 't1_flux_bias_line', 't1_inductive',
                  't1_quasiparticle_tunneling'],
        'sweepable': ['EJ', 'EC', 'EL', 'flux'], 'dispersion': ['flux'],
    },
    'flux_qubit': {
        'label': 'Flux qubit', 'abbr': 'FQ', 'cls': 'FluxQubit', 'wave': 'phi2d', 'prefix': 'Q',
        'description': 'Three-junction flux qubit (scqubits FluxQubit) in the charge basis of the two loop variables (φ1, φ2).',
        'params': [p('EJ1', 'EJ1', 'GHz', '1.0', positive=True), p('EJ2', 'EJ2', 'GHz', '1.0', positive=True), p('EJ3', 'EJ3', 'GHz', '0.8', positive=True),
                   p('ECJ1', 'ECJ1', 'GHz', '0.016', positive=True), p('ECJ2', 'ECJ2', 'GHz', '0.016', positive=True),
                   p('ECJ3', 'ECJ3', 'GHz', '0.021', positive=True), p('ECg1', 'ECg1', 'GHz', '0.83', positive=True),
                   p('ECg2', 'ECg2', 'GHz', '0.83', positive=True), p('ng1', 'ng1', '2e', '0.0'), p('ng2', 'ng2', '2e', '0.0'),
                   p('flux', 'External flux Φ/Φ0', 'Φ0', '0.4'), p('ncut', 'Charge cutoff ncut', '', '10', type='int', lo=1, hi=60), tdim('10')],
        'operators': [op('n_1_operator', 'n1'), op('n_2_operator', 'n2'), op('exp_i_phi_1_operator', 'exp(iφ1)'), op('exp_i_phi_2_operator', 'exp(iφ2)'),
                      op('cos_phi_1_operator', 'cos φ1'), op('cos_phi_2_operator', 'cos φ2'), op('sin_phi_1_operator', 'sin φ1'),
                      op('sin_phi_2_operator', 'sin φ2')],
        'noise': ['tphi_1_over_f_cc1', 'tphi_1_over_f_cc2', 'tphi_1_over_f_cc3', 'tphi_1_over_f_cc', 'tphi_1_over_f_flux'],
        'sweepable': ['EJ1', 'EJ2', 'EJ3', 'ECJ1', 'ECJ2', 'ECJ3', 'ECg1', 'ECg2', 'ng1', 'ng2', 'flux'], 'dispersion': ['ng1', 'ng2', 'flux'],
    },
    'zeropi': {
        'label': '0-π qubit', 'abbr': '0π', 'cls': 'ZeroPi', 'wave': 'phi2d', 'prefix': 'Q',
        'description': 'Zero-pi qubit (scqubits ZeroPi) in the (φ, θ) description: φ on a grid, θ in the charge basis.',
        'params': [p('EJ', 'Josephson energy EJ', 'GHz', '10.0', positive=True), p('EL', 'Inductive energy EL', 'GHz', '0.04', positive=True),
                   p('ECJ', 'Junction charging energy ECJ', 'GHz', '20.0', positive=True), p('EC', 'Charging energy EC', 'GHz', '0.04', positive=True),
                   p('dEJ', 'EJ disorder dEJ', '', '0.0'), p('dCJ', 'ECJ disorder dCJ', '', '0.0'), p('ng', 'Offset charge ng', '2e', '0.1'),
                   p('flux', 'External flux Φ/Φ0', 'Φ0', '0.23'), *GRID, p('ncut', 'Charge cutoff ncut', '', '30', type='int', lo=1, hi=200), ECS,
                   tdim('10')],
        'operators': [op('phi_operator', 'φ'), op('n_theta_operator', 'nθ'), op('cos_theta_operator', 'cos θ'), op('sin_theta_operator', 'sin θ'),
                      op('i_d_dphi_operator', 'i d/dφ')],
        'noise': ['tphi_1_over_f_cc', 'tphi_1_over_f_flux', 't1_flux_bias_line', 't1_inductive'],
        'sweepable': ['EJ', 'EL', 'ECJ', 'EC', 'dEJ', 'dCJ', 'ng', 'flux'], 'dispersion': ['ng', 'flux'],
    },
    'full_zeropi': {
        'label': 'Full 0-π qubit', 'abbr': 'F0π', 'cls': 'FullZeroPi', 'wave': None, 'prefix': 'Q',
        'description': 'Zero-pi qubit with the ζ mode and all circuit disorder (scqubits FullZeroPi): the φ-θ part is diagonalized first, then combined with ζ.',
        'params': [p('EJ', 'Josephson energy EJ', 'GHz', '10.0', positive=True), p('EL', 'Inductive energy EL', 'GHz', '0.04', positive=True),
                   p('ECJ', 'Junction charging energy ECJ', 'GHz', '20.0', positive=True), p('EC', 'Charging energy EC', 'GHz', '0.04', positive=True),
                   p('dEJ', 'EJ disorder dEJ', '', '0.05'), p('dCJ', 'ECJ disorder dCJ', '', '0.05'), p('dC', 'C disorder dC', '', '0.08'),
                   p('dEL', 'EL disorder dEL', '', '0.05'), p('flux', 'External flux Φ/Φ0', 'Φ0', '0.23'), p('ng', 'Offset charge ng', '2e', '0.1'),
                   p('zeropi_cutoff', '0-π basis size', '', '10', type='int', lo=2, hi=200), p('zeta_cutoff', 'ζ basis size', '', '40', type='int', lo=2, hi=500),
                   *GRID, p('ncut', 'Charge cutoff ncut', '', '30', type='int', lo=1, hi=200), ECS, tdim('10')],
        'operators': [op('phi_operator', 'φ'), op('n_theta_operator', 'nθ'), op('i_d_dphi_operator', 'i d/dφ')],
        'noise': ['tphi_1_over_f_cc', 'tphi_1_over_f_flux', 't1_flux_bias_line', 't1_inductive'],
        'sweepable': ['EJ', 'EL', 'ECJ', 'EC', 'dEJ', 'dCJ', 'dC', 'dEL', 'flux', 'ng'], 'dispersion': ['ng', 'flux'],
    },
    'cos2phi': {
        'label': 'cos 2φ qubit', 'abbr': 'C2φ', 'cls': 'Cos2PhiQubit', 'wave': None, 'prefix': 'Q',
        'description': 'cos 2φ qubit (scqubits Cos2PhiQubit) in the (φ, θ, ζ) description.',
        'params': [p('EJ', 'Josephson energy EJ', 'GHz', '15.0', positive=True), p('ECJ', 'Junction charging energy ECJ', 'GHz', '2.0', positive=True),
                   p('EL', 'Inductive energy EL', 'GHz', '1.0', positive=True), p('EC', 'Charging energy EC', 'GHz', '0.04', positive=True),
                   p('dL', 'EL disorder dL', '', '0.6'), p('dCJ', 'ECJ disorder dCJ', '', '0.0'), p('dEJ', 'EJ disorder dEJ', '', '0.0'),
                   p('flux', 'External flux Φ/Φ0', 'Φ0', '0.5'), p('ng', 'Offset charge ng', '2e', '0.0'),
                   p('ncut', 'Charge cutoff ncut', '', '7', type='int', lo=1, hi=40), p('zeta_cut', 'ζ cutoff', '', '30', type='int', lo=2, hi=200),
                   p('phi_cut', 'φ cutoff', '', '7', type='int', lo=2, hi=60), tdim('10')],
        'operators': [op('phi_operator', 'φ'), op('n_phi_operator', 'nφ'), op('zeta_operator', 'ζ'), op('n_zeta_operator', 'nζ'),
                      op('n_theta_operator', 'nθ'), op('phi_1_operator', 'φ1'), op('phi_2_operator', 'φ2'), op('n_1_operator', 'n1'),
                      op('n_2_operator', 'n2')],
        'noise': ['tphi_1_over_f_cc', 'tphi_1_over_f_flux', 'tphi_1_over_f_ng', 't1_capacitive', 't1_inductive', 't1_purcell'],
        'sweepable': ['EJ', 'ECJ', 'EL', 'EC', 'dL', 'dCJ', 'dEJ', 'flux', 'ng'], 'dispersion': ['ng', 'flux'],
    },
    'generic_qubit': {
        'label': 'Generic qubit', 'abbr': 'GQ', 'cls': 'GenericQubit', 'wave': None, 'prefix': 'Q',
        'description': 'Two-level system (scqubits GenericQubit): H = ½ E σz.',
        'params': [p('E', 'Qubit energy E', 'GHz', '5.0', positive=True)],
        'operators': [op('sx_operator', 'σx'), op('sy_operator', 'σy'), op('sz_operator', 'σz'), op('sp_operator', 'σ+'), op('sm_operator', 'σ-')],
        'noise': [], 'sweepable': ['E'], 'dispersion': [],
    },
    'oscillator': {
        'label': 'Oscillator', 'abbr': 'OSC', 'cls': 'Oscillator', 'wave': None, 'prefix': 'R',
        'description': 'Harmonic oscillator (scqubits Oscillator): H = E_osc a†a, with l_osc the oscillator length of φ and n.',
        'params': [p('E_osc', 'Frequency E_osc', 'GHz', '5.0', positive=True),
                   p('l_osc', 'Oscillator length l_osc (blank: n and φ unavailable)', '', '1', type='optfloat', positive=True), tdim('6')],
        'operators': OSC_OPS, 'noise': [], 'sweepable': ['E_osc', 'l_osc'], 'dispersion': [],
    },
    'kerr_oscillator': {
        'label': 'Kerr oscillator', 'abbr': 'KO', 'cls': 'KerrOscillator', 'wave': None, 'prefix': 'R',
        'description': 'Anharmonic oscillator (scqubits KerrOscillator): H = E_osc a†a - K (a†)² a².',
        'params': [p('E_osc', 'Frequency E_osc', 'GHz', '5.0', positive=True), p('K', 'Kerr coefficient K', 'GHz', '0.05'),
                   p('l_osc', 'Oscillator length l_osc (blank: n and φ unavailable)', '', '1', type='optfloat', positive=True), tdim('6')],
        'operators': OSC_OPS, 'noise': [], 'sweepable': ['E_osc', 'K', 'l_osc'], 'dispersion': [],
    },
}

# ------------------------------------------------------------------ components of the sheet
_DUAL = "The value is in GHz; a suffix converts a physical one with scqubits' own helper: "

COMPONENTS: dict[str, dict[str, Any]] = {
    'ground': {'label': 'Ground', 'category': 'Ports & wires', 'prefix': 'GND', 'terminals': ['g'], 'params': [],
               'description': 'Ground (node 0 of the circuit). Every ground symbol is the same node.'},
    'node': {'label': 'Node', 'category': 'Ports & wires', 'prefix': 'N', 'terminals': ['n'], 'params': [],
             'description': 'A junction dot: wire any number of terminals to it. A coupling can be wired to a circuit by one of its nodes.'},
    'capacitor': {
        'label': 'Capacitor', 'category': 'Circuit parts', 'prefix': 'C', 'terminals': ['1', '2'],
        'description': 'Capacitor, branch C: charging energy EC = e²/2C in GHz. ' + _DUAL + 'type 10fF or 0.2pF.',
        'params': [p('ec', 'Charging energy EC', 'GHz', '0.3', quant='EC')]},
    'inductor': {
        'label': 'Inductor', 'category': 'Circuit parts', 'prefix': 'L', 'terminals': ['1', '2'],
        'description': 'Inductor, branch L: inductive energy EL = Φ0²/(4π²L) in GHz. ' + _DUAL + 'type 2nH.',
        'params': [p('el', 'Inductive energy EL', 'GHz', '0.5', quant='EL')]},
    'jj': {
        'label': 'Josephson junction', 'category': 'Circuit parts', 'prefix': 'J', 'terminals': ['1', '2'],
        'description': 'Junction, branch JJ: -EJ cos φ with EJ = Φ0 Ic/2π in GHz, in parallel with its capacitance (charging energy ECJ). '
                       + _DUAL + 'type 30nA for EJ, 2fF for ECJ.',
        'params': [p('ej', 'Josephson energy EJ', 'GHz', '15.0', quant='EJ'), p('ecj', 'Junction charging energy ECJ', 'GHz', '100', quant='EC')]},
    'jj2': {
        'label': 'Junction, 2nd harmonic', 'category': 'Circuit parts', 'prefix': 'J', 'terminals': ['1', '2'],
        'description': 'Branch JJ2: -EJ1 cos φ - EJ2 cos 2φ, a junction with a second harmonic in its current-phase relation.',
        'params': [p('ej', 'First-harmonic energy EJ1', 'GHz', '15.0', quant='EJ'), p('ej2', 'Second-harmonic energy EJ2', 'GHz', '1.0', quant='EJ'),
                   p('ecj', 'Junction charging energy ECJ', 'GHz', '100', quant='EC')]},
    'jjn': {
        'label': 'Junction, n harmonics', 'category': 'Circuit parts', 'prefix': 'J', 'terminals': ['1', '2'],
        'description': 'Branch JJn: -Σ EJk cos(kφ) for k = 1..n (n from 3 to 6): only the first n of the energies below are used.',
        'params': [p('order', 'Number of harmonics n', '', '3', type='int', lo=3, hi=6),
                   p('ej', 'Energy EJ1 of cos φ', 'GHz', '15.0', quant='EJ'), p('ej2', 'Energy EJ2 of cos 2φ', 'GHz', '1.0', quant='EJ'),
                   p('ej3', 'Energy EJ3 of cos 3φ', 'GHz', '0.1', quant='EJ'), p('ej4', 'Energy EJ4 of cos 4φ', 'GHz', '0.0', quant='EJ'),
                   p('ej5', 'Energy EJ5 of cos 5φ', 'GHz', '0.0', quant='EJ'), p('ej6', 'Energy EJ6 of cos 6φ', 'GHz', '0.0', quant='EJ'),
                   p('ecj', 'Junction charging energy ECJ', 'GHz', '100', quant='EC')]},
    'jjs': {
        'label': 'Junction, sawtooth', 'category': 'Circuit parts', 'prefix': 'J', 'terminals': ['1', '2'],
        'description': 'Branch JJs: a junction with a sawtooth current-phase relation, as scqubits defines it.',
        'params': [p('ej', 'Josephson energy EJ', 'GHz', '5.0', quant='EJ'), p('ecj', 'Junction charging energy ECJ', 'GHz', '100', quant='EC')]},
    'ml': {
        'label': 'Mutual inductance', 'category': 'Circuit parts', 'prefix': 'M', 'terminals': [],
        'description': 'Branch ML: mutual inductance between two inductors of the sheet, as the energy EML = Φ0²/(4π² M) in GHz '
                       '(or a physical value such as 0.5nH). It has no terminals: choose the two inductors below.',
        'params': [p('l1', 'First inductor', '', '', kind='component', of=['inductor']),
                   p('l2', 'Second inductor', '', '', kind='component', of=['inductor']),
                   p('eml', 'Mutual energy EML', 'GHz', '10', quant='EL')]},
    'circuit': {
        'label': 'Circuit settings', 'category': 'Setup', 'prefix': 'CIR', 'terminals': [],
        'description': "Optional settings of the circuit that contains the part named below (the name of this part is the circuit's name): "
                       'truncated dimension, basis of the extended variables, cutoffs, flux allocation, variable transformation and '
                       "hierarchical diagonalization. A circuit without one uses scqubits' defaults.",
        'params': [p('part', 'A part of the circuit', '', '', kind='component', of=list(NETLIST_TYPES)), tdim('10', 5000),
                   p('ext_basis', 'Basis of extended variables', '', 'harmonic', kind='choice',
                     options=[{'value': 'harmonic', 'label': 'Harmonic oscillator'}, {'value': 'discretized', 'label': 'Discretized φ'}]),
                   p('basis_completion', 'Basis completion', '', 'heuristic', kind='choice',
                     options=[{'value': 'heuristic', 'label': 'Heuristic'}, {'value': 'canonical', 'label': 'Canonical'}]),
                   p('cutoffs', 'Cutoffs (e.g. cutoff_n_1=10, cutoff_ext_2=60)', '', ''),
                   p('phi_range', 'Discretized φ ranges (e.g. 2=-18.8:18.8)', '', ''),
                   yesno('dynamic_flux', 'Dynamic flux grouping'),
                   p('closure', 'Closure branches (part names, one per flux)', '', ''),
                   p('transformation', 'Variable transformation (matrix as JSON)', '', ''),
                   p('hierarchy', 'System hierarchy (e.g. [[1],[2,3]])', '', ''),
                   p('subsystem_dims', 'Subsystem truncated dims (e.g. [4,[6,6]])', '', ''),
                   p('values', 'Flux / offset charges (e.g. Φ1=0.2, ng1=0.1)', '', '')]},
    'coupling': {
        'label': 'Coupling', 'category': 'Coupling', 'prefix': 'g', 'terminals': ['1', '2'],
        'description': 'Interaction term between the two subsystems it is wired to (scqubits InteractionTerm / InteractionTermStr). '
                       'Wire each terminal to the link of a qubit or resonator block, or to a node or a part of a circuit.',
        'params': [p('g', 'Coupling strength g', 'GHz', '0.1'),
                   p('mode', 'Form', '', 'product', kind='choice',
                     options=[{'value': 'product', 'label': 'g · A · B'}, {'value': 'expression', 'label': 'Expression'}]),
                   p('op1', 'Operator A (terminal 1)', '', ''), p('op2', 'Operator B (terminal 2)', '', ''),
                   yesno('add_hc', 'Add Hermitian conjugate'),
                   p('expr', 'Expression (the names below, and g)', '', 'g*(a+a.dag())*(b+b.dag())'),
                   p('ops1', 'Names for side 1 (name=operator, ...)', '', 'a=annihilation_operator'),
                   p('ops2', 'Names for side 2 (name=operator, ...)', '', 'b=annihilation_operator')]},
}
# Every subsystem block is also a component of the sheet, with one terminal: the link a coupling is wired to.
for _t, _d in SUBSYSTEMS.items():
    COMPONENTS[_t] = {'label': _d['label'], 'category': 'Qubits & resonators', 'prefix': _d['prefix'], 'terminals': ['l'],
                      'description': _d['description'], 'params': _d['params']}

CATALOG_ORDER = ('ground', 'node', 'capacitor', 'inductor', 'jj', 'jj2', 'jjn', 'jjs', 'ml', *BLOCK_TYPES, 'coupling', 'circuit')

SETTINGS = {'diag': 'default'}
DIAG_METHODS = {'default': None, 'dense': ('evals_scipy_dense', 'esys_scipy_dense'), 'sparse': ('evals_scipy_sparse', 'esys_scipy_sparse')}
# Analysis limits, also shown on the page.
LIMITS = {'evals': 200, 'sweep_points': 400, 'sweep_points_2d': 2500, 'dim': 20000}


def diag_options(diag: str) -> dict[str, str]:
    """Return the keyword arguments that choose the diagonalization routines of setting `diag`.

    The scqubits default needs none, so it gives an empty dict.
    """
    methods = DIAG_METHODS[diag]
    if not methods:
        return {}
    return {'evals_method': methods[0], 'esys_method': methods[1]}


def terminals_of(type_: str, params: dict[str, Any]) -> list[str]:  # noqa: ARG001  # pylint: disable=unused-argument
    """Return the terminal names of a component type; no type of this engine depends on its parameters."""
    return list(COMPONENTS[type_]['terminals'])


def public() -> dict[str, Any]:
    """Return what GET /scq/catalog sends: the library without internals, the noise channels, settings and limits."""
    return {
        'engine': ENGINE,
        'categories': list(CATEGORIES),
        'components': common.public_components(COMPONENTS, CATALOG_ORDER),
        'subsystems': {t: {'abbr': d['abbr'], 'cls': d['cls'], 'operators': d['operators'], 'noise': d['noise'], 'wave': d['wave'],
                           'sweepable': d['sweepable'], 'dispersion': d['dispersion']} for t, d in SUBSYSTEMS.items()},
        'channels': {k: {'label': c['label'], 'kind': c['kind'], 'params': c['params']} for k, c in CHANNELS.items()},
        'circuit_channels': list(CIRCUIT_CHANNELS),
        'settings': SETTINGS,
        'limits': LIMITS,
    }
