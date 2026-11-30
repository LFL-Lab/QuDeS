// Test data for the scqubits engine's page and panels, used without a backend.
//
// It holds a catalog like the real one, documents, and the answers the analyses give for a transmon coupled to a
// resonator. The values are fixtures, not physics references.

/**
 * A catalog parameter spec.
 *
 * @param {string} key The parameter key.
 * @param {string} label The label shown.
 * @param {string} [unit=''] The unit.
 * @param {string} [def=''] The default value, as text.
 * @param {object} [extra={}] More fields, such as `quant` or `kind`.
 * @returns {object} The spec.
 */
export const p = (key, label, unit = '', def = '', extra = {}) => ({ key, label, unit, default: def, ...extra })

// A catalog component definition.
const base = (type, label, category, prefix, terminals, params = [], description = label) => ({
  type,
  label,
  category,
  prefix,
  terminals,
  description,
  params,
})

// A parameter whose value is picked from a list.
const choice = (key, label, def, values) => p(key, label, '', def, { kind: 'choice', options: values.map((v) => ({ value: v, label: v })) })

export const CATALOG = {
  engine: 'scq',
  categories: ['Ports & wires', 'Circuit parts', 'Qubits & resonators', 'Coupling', 'Setup'],
  components: [
    base('ground', 'Ground', 'Ports & wires', 'GND', ['g']),
    base('node', 'Node', 'Ports & wires', 'N', ['n']),
    base('capacitor', 'Capacitor', 'Circuit parts', 'C', ['1', '2'], [p('ec', 'Charging energy EC', 'GHz', '0.3', { quant: 'EC' })]),
    base('jj', 'Josephson junction', 'Circuit parts', 'J', ['1', '2'], [p('ej', 'Josephson energy EJ', 'GHz', '15.0', { quant: 'EJ' }), p('ecj', 'Junction charging energy ECJ', 'GHz', '100', { quant: 'EC' })]),
    base('transmon', 'Transmon', 'Qubits & resonators', 'Q', ['l'], [p('EJ', 'Josephson energy EJ', 'GHz', '15.0'), p('EC', 'Charging energy EC', 'GHz', '0.3'), p('ng', 'Offset charge ng', '2e', '0.0'), p('ncut', 'Charge cutoff ncut', '', '30'), p('truncated_dim', 'Truncated dimension', '', '10')]),
    base('oscillator', 'Oscillator', 'Qubits & resonators', 'R', ['l'], [p('E_osc', 'Frequency E_osc', 'GHz', '5.0'), p('truncated_dim', 'Truncated dimension', '', '6')]),
    base('coupling', 'Coupling', 'Coupling', 'g', ['1', '2'], [
      p('g', 'Coupling strength g', 'GHz', '0.1'),
      choice('mode', 'Form', 'product', ['product', 'expression']),
      p('op1', 'Operator A (terminal 1)'),
      p('op2', 'Operator B (terminal 2)'),
      choice('add_hc', 'Add Hermitian conjugate', 'no', ['no', 'yes']),
      p('expr', 'Expression', '', 'g*(a+a.dag())*(b+b.dag())'),
      p('ops1', 'Names for side 1', '', 'a=annihilation_operator'),
      p('ops2', 'Names for side 2', '', 'b=annihilation_operator'),
    ]),
    base('circuit', 'Circuit settings', 'Setup', 'CIR', [], [p('part', 'A part of the circuit', '', '', { kind: 'component', of: ['capacitor', 'jj'] }), p('truncated_dim', 'Truncated dimension', '', '10')]),
  ],
  subsystems: {},
  channels: {
    t1_capacitive: { label: 'T1, dielectric loss (capacitive)', kind: 't1', params: [p('Q_cap', 'Q capacitive', '', ''), p('T', 'Temperature', 'K', '0.015')] },
    tphi_1_over_f_cc: { label: 'Tφ, 1/f critical-current noise', kind: 'tphi', params: [p('A_noise', 'Critical-current noise A', 'Ic', '1e-7')] },
  },
  circuit_channels: ['t1_capacitive'],
  settings: { diag: 'default' },
  limits: { evals: 200 },
}

/** A sheet component, unrotated and unmirrored. */
export const comp = (id, type, x, y, params = {}) => ({ id, type, x, y, rotation: 0, mirror: false, params })

/** A wire between terminals given as [component, terminal] pairs. */
export const wire = (id, a, b) => ({ id, a: { component: a[0], terminal: a[1] }, b: { component: b[0], terminal: b[1] }, route: 'hv' })

export const PAIR = {
  engine: 'scq',
  name: 'qr',
  settings: { diag: 'default' },
  components: [
    comp('Q1', 'transmon', 100, 120, { EJ: '15.0', EC: '0.3', ng: '0.0', ncut: '30', truncated_dim: '4' }),
    comp('R1', 'oscillator', 400, 120, { E_osc: '6', truncated_dim: '5' }),
    comp('g1', 'coupling', 260, 120, { g: '0.1', mode: 'product', op1: 'n_operator', op2: 'a_plus_adag', add_hc: 'no', expr: '', ops1: '', ops2: '' }),
  ],
  wires: [wire('w1', ['Q1', 'l'], ['g1', '1']), wire('w2', ['g1', '2'], ['R1', 'l'])],
}

const OPS_Q = [
  { name: 'n_operator', label: 'n (charge)' },
  { name: 'cos_phi_operator', label: 'cos φ' },
]
export const DESCRIBE = {
  ok: true,
  composite: true,
  dim: 20,
  subsystems: [
    { id: 'Q1', kind: 'block', type: 'transmon', cls: 'Transmon', dim: 4, parts: ['Q1'], operators: OPS_Q, wave: 'phi1d', hilbert_dim: 61, channels: ['tphi_1_over_f_cc', 't1_capacitive'], dispersion: ['ng'] },
    { id: 'R1', kind: 'block', type: 'oscillator', cls: 'Oscillator', dim: 5, parts: ['R1'], operators: [{ name: 'a_plus_adag', label: 'a + a†' }], wave: null, hilbert_dim: 5, channels: [], dispersion: [] },
  ],
  couplings: [{ id: 'g1', a: 'Q1', b: 'R1', mode: 'product', text: '0.1 n_operator(Q1) a_plus_adag(R1)' }],
  parameters: [
    { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz', owner: 'Q1', value: 15 },
    { id: 'Q1.EC', label: 'Q1 Charging energy EC', unit: 'GHz', owner: 'Q1', value: 0.3 },
    { id: 'Q1.ng', label: 'Q1 Offset charge ng', unit: '2e', owner: 'Q1', value: 0 },
    { id: 'R1.E_osc', label: 'R1 Frequency E_osc', unit: 'GHz', owner: 'R1', value: 6 },
    { id: 'g1.g', label: 'g1 coupling g', unit: 'GHz', owner: 'g1', value: 0.1 },
  ],
}

export const SPECTRUM_SYSTEM = {
  ok: true,
  kind: 'system',
  target: '__system__',
  subsystems: ['Q1', 'R1'],
  dims: [4, 5],
  dim: 20,
  labeling: 'DE',
  evals: [-12.078, -6.43, -6.045, -1.0925],
  relative: [0, 5.648, 6.0327, 10.9855],
  levels: [
    { index: 0, energy: -12.078, relative: 0, bare: [0, 0], components: [{ bare: [0, 0], prob: 0.9998 }] },
    { index: 1, energy: -6.43, relative: 5.648, bare: [1, 0], components: [{ bare: [1, 0], prob: 0.912 }, { bare: [0, 1], prob: 0.088 }] },
    { index: 2, energy: -6.045, relative: 6.0327, bare: [0, 1], components: [{ bare: [0, 1], prob: 0.912 }, { bare: [1, 0], prob: 0.088 }] },
    { index: 3, energy: -1.0925, relative: 10.9855, bare: [2, 0], components: [{ bare: [2, 0], prob: 0.99 }] },
  ],
  by_bare: [
    { bare: [0, 0], dressed: 0, energy: -12.078 },
    { bare: [1, 0], dressed: 1, energy: -6.43 },
  ],
  dispersive: {
    lamb: { Q1: [0, -0.0347, -0.0349, -0.0284], R1: [0, 0.0327, 0.0634, null, null] },
    ac_stark: [{ qubit: 'Q1', oscillator: 'R1', by_photon: [0, -0.03233, null, null, null] }],
    kerr: [
      { a: 'Q1', b: 'Q1', osc: false, values: [[0, 0, 0], [0, -0.31, -0.689], [0, -0.689, null]] },
      { a: 'R1', b: 'R1', osc: true, values: -0.000978 },
    ],
  },
}

export const SPECTRUM_Q1 = {
  ok: true,
  kind: 'subsystem',
  target: 'Q1',
  cls: 'Transmon',
  dim: 61,
  evals: [-12.077, -6.394, -1.0566, 3.896],
  relative: [0, 5.6826, 11.0204, 15.973],
  transitions: [
    [0, 5.6826, 11.0204, 15.973],
    [-5.6826, 0, 5.3378, 10.29],
    [-11.0204, -5.3378, 0, 4.9526],
    [-15.973, -10.29, -4.9526, 0],
  ],
  e01: 5.6826,
  anharmonicity: -0.3448,
  components: [
    [{ index: 30, label: 'n = 0', prob: 0.98 }],
    [{ index: 31, label: 'n = 1', prob: 0.5 }, { index: 29, label: 'n = -1', prob: 0.49 }],
    [{ index: 30, label: 'n = 0', prob: 0.5 }],
    [{ index: 30, label: 'n = 0', prob: 0.4 }],
  ],
}

export const MATRIX_Q1 = {
  ok: true,
  kind: 'subsystem',
  target: 'Q1',
  operator: 'n_operator',
  evals: [-12.077, -6.394, -1.0566],
  matrix: { re: [[0, 1.0878, 0], [1.0878, 0, 1.4903], [0, 1.4903, 0]], im: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] },
  abs: [[0, 1.0878, 0], [1.0878, 0, 1.4903], [0, 1.4903, 0]],
}

export const WAVE_1D = {
  ok: true,
  dim: 1,
  basis: 'phi',
  x: [-3, 0, 3],
  xlabel: 'φ',
  potential: [-15, -15, -15],
  scale: 2,
  states: [
    { index: 0, energy: -12, y: [0.1, 0.5, 0.1], offset: [-11.8, -11, -11.8] },
    { index: 1, energy: -6.4, y: [0.2, 0, 0.2], offset: [-6, -6.4, -6] },
  ],
}

export const WAVE_2D = {
  ok: true,
  dim: 2,
  x: [0, 1, 2],
  y: [0, 1],
  xlabel: 'φ1',
  ylabel: 'φ2',
  z: [[0.1, 0.5, 0.2], [0.3, 0.9, 0.4]],
  state: 0,
  energy: -1,
  mode: 'abs-sqr',
  potential: { x: [0, 1], y: [0, 1], z: [[1, 2], [3, 4]] },
}

export const SWEEP_SPECTRUM = {
  ok: true,
  target: '__system__',
  param: { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz' },
  x: [10, 15, 20],
  levels: 2,
  series: [{ level: 0, y: [-8, -12, -16] }, { level: 1, y: [-3, -6, -9] }],
  subtract_ground: false,
  avoided: [{ levels: [0, 1], gap: 3.5, at: 10 }],
  dispersive: [{ name: 'ac-Stark χ Q1-R1 (1 photon)', y: [-0.02, -0.03, -0.04] }],
}

export const SWEEP_MAP = {
  ok: true,
  target: 'Q1',
  x: [10, 15, 20],
  y: [0.2, 0.3],
  z: [[4.9, 5.7, 6.4], [3.9, 4.6, 5.2]],
  xparam: { id: 'Q1.EJ', label: 'Q1 Josephson energy EJ', unit: 'GHz' },
  yparam: { id: 'Q1.EC', label: 'Q1 Charging energy EC', unit: 'GHz' },
  quantity: 'E1 - E0',
}

export const COHERENCE = {
  ok: true,
  target: 'Q1',
  levels: [0, 1],
  total: true,
  unit: 'ns',
  channels: [
    { channel: 't1_capacitive', kind: 't1', time: 29107.46, rate: 3.4355e-5 },
    { channel: 'tphi_1_over_f_cc', kind: 'tphi', time: 1802922.69, rate: 5.5465e-7 },
  ],
  t1_effective: 29107.46,
  tphi_effective: 1802922.69,
  t2_effective: 56394.0,
}

export const HAMILTONIAN_BLOCK = {
  ok: true,
  kind: 'block',
  name: 'Q1',
  cls: 'Transmon',
  formula: 'H = 4 EC (n - ng)² - EJ cos φ',
  description: 'Transmon (scqubits Transmon)',
  params: { EJ: 15, EC: 0.3, ng: 0, ncut: 30, truncated_dim: 4 },
}

export const HAMILTONIAN_CIRCUIT = {
  ok: true,
  kind: 'circuit',
  name: 'CIR1',
  description: 'branches:\n- [JJ, 0, 1, EJ_J1=15, ECJ_J1=1e6]\n',
  variables: { periodic: [1], extended: [], free: [], frozen: [] },
  hamiltonian: { text: '-EJ_J1*cos(θ1) + 4*EC_C1*n1**2', latex: '- EJ_{J1} \\cos{\\theta_1}' },
  lagrangian: { text: 'EJ cos(φ1)', latex: '' },
  lagrangian_new: { text: 'EJ cos(θ1)', latex: '' },
  potential: { text: '-EJ_J1*cos(θ1)', latex: '' },
  transformation: { matrix: [[1]], inverse: [[1]], new_in_node: ['θ1 = φ1'], node_in_new: ['φ1 = θ1'], basis_completion: 'heuristic' },
  external_fluxes: [{ flux: 'Φ1', branch: 'L1', loop: ['J1', 'L1'] }],
  offset_charges: ['ng1'],
  free_charges: [],
  cutoffs: { cutoff_n_1: 30 },
  grounded: true,
  ext_basis: 'harmonic',
  harmonic: false,
  hilbert_dim: 61,
}

export const ABOUT = {
  scqubits: '4.3.1',
  qutip: '5.3.1',
  scipy: '1.17.1',
  numpy: '1.26.4',
  units: 'GHz',
  time_unit: 'ns',
  settings: { PROGRESSBAR_DISABLED: true, NUM_CPUS: 1, AUTORUN_SWEEP: false },
  limits: { evals: 200, sweep_points: 400, sweep_points_2d: 2500, dim: 20000, time_limit_s: 120 },
  note: 'Energies are in GHz (h = 1) and times in ns.',
}
