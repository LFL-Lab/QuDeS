/**
 * The prepared examples of the static demo: what the pages show in place of a backend's answers.
 *
 * The data is invented. It follows the shapes the pages' own tests and the end-to-end tutorials use (the one-qubit chip
 * of src/test-utils/designFixtures.js, the mock cluster of e2e/pages-helpers.js), so each page renders as it does with
 * a real backend. Nothing here was computed by a solver.
 */

// Polygons are [polygon][ring][point][x, y] in the design's units (mm here), y up, rings closed.
const rect = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]

const shape = (id, component, element, kind, subtract, polygons, lines = []) => ({
  id, component, element, kind, layer: 1, chip: 'main', subtract, helper: false, polygons, lines,
})

const EXAMPLE_DESIGN = {
  units: 'mm',
  bounds: [0, 0, 1, 1],
  chips: [{ name: 'main', bounds: [0, 0, 1, 1] }],
  layers: [1],
  components: [
    { name: 'Q1', id: 1, class_name: 'TransmonPocket', module: 'qiskit_metal.qlibrary.qubits', shape_count: 2,
      options: { pos_x: '0.3mm', pos_y: '0.5mm', pad_width: '200um', chip: 'main', orientation: 0 } },
    { name: 'TL', id: 2, class_name: 'RouteStraight', module: 'qiskit_metal.qlibrary.tlines', shape_count: 2,
      options: { trace_width: '20um' } },
  ],
  shapes: [
    shape(0, 'Q1', 'pad', 'poly', false, [rect(0.2, 0.4, 0.4, 0.6)]),
    shape(1, 'Q1', 'pocket', 'poly', true, [rect(0.1, 0.3, 0.5, 0.7)]),
    shape(2, 'TL', 'trace', 'path', false, [rect(0.5, 0.49, 1.0, 0.51)]),
    shape(3, 'TL', 'trace_gap', 'path', true, [rect(0.5, 0.47, 1.0, 0.53)]),
  ],
  ground: [{ chip: 'main', layer: 1, polygons: [[rect(0, 0, 1, 1)[0], rect(0.1, 0.3, 0.5, 0.7)[0], rect(0.5, 0.47, 1.0, 0.53)[0]]] }],
  variables: {},
  jj_wires: [],
  jj_points: [],
  open_ends: [],
  ports: [],
  mesh_rules: [],
}

const CURRENT_DESIGN = {
  ok: true,
  script_path: 'backend/samples/practice_chip.py',
  elapsed_s: 2.5,
  loaded_at: 1000,
  log: '',
  can_undo: false,
  can_redo: false,
  region: null,
  design: EXAMPLE_DESIGN,
}

const TOOLS = {
  gdsfactory: { label: 'gdsfactory', available: true, version: 'gdsfactory', note: null },
  gdswell: { label: 'gdswell', available: true, version: 'gdswell', note: null },
  metal: { label: 'Qiskit Metal', available: true, version: 'qiskit-metal', note: null },
  devicelayout: { label: 'DeviceLayout.jl', available: false, version: null, note: 'Not part of the static demo.' },
}

const LIBRARY = {
  tool: 'gdsfactory',
  components: [
    { name: 'straight', category: 'Waveguides', doc: 'A straight coplanar waveguide.',
      params: [{ name: 'length', type: 'number', default: 10 }] },
    { name: 'launcher', category: 'Waveguides', doc: '', params: [] },
    { name: 'double_pad_transmon', category: 'Qubits', doc: 'Two pads and a junction.',
      params: [{ name: 'pad_size', type: 'pair', default: [250, 400] }] },
  ],
}

// The mock cluster of the HPC tutorials: a made-up host, partitions and jobs.
const HPC_HOST = 'login.cluster.example'
const HPC_CONFIG = {
  host: HPC_HOST,
  port: 22,
  default_subfolder: 'aedt_runs',
  default_partition: 'main',
  partitions: [
    { name: 'main', purpose: 'General CPU jobs' },
    { name: 'gpu', purpose: 'GPU nodes' },
    { name: 'bigmem', purpose: 'Large-memory nodes' },
  ],
}
const HPC_STATUS = { type: 'status', state: 'connected', host: HPC_HOST, user: 'demo' }
const HPC_USER_INFO = {
  accounts: ['acct_a', 'acct_b'],
  default_account: 'acct_b',
  storage: [
    { name: 'home', kind: 'home', path: '/home/demo', exists: true },
    { name: 'scratch', kind: 'scratch', path: '/scratch/demo', exists: true },
  ],
}
const hpcJob = (over) => ({
  id: 'j1', name: 'chipA', slurm_id: '1001', state: 'COMPLETED', elapsed: '01:02:03', submitted_at: 1700000000,
  local_aedt: 'chipA.aedt', user: 'demo', host: HPC_HOST, remote_dir: '/scratch/demo/aedt_runs/chipA_1', fetch: null,
  message: '', ...over,
})
const HPC_JOBS = [
  hpcJob({ id: 'j3', name: 'chipB', slurm_id: '1003', state: 'RUNNING', elapsed: '00:41:10', remote_dir: '/scratch/demo/aedt_runs/chipB_1' }),
  hpcJob({ id: 'j2', name: 'chipA sweep', slurm_id: '1002', state: 'PENDING', elapsed: null, remote_dir: '/scratch/demo/aedt_runs/chipA_2' }),
  hpcJob({}),
]
const hpcQueue = (partition, cpus) => ({
  partition, cpus, capacity_cpus: 512, unlimited: false, ahead: 12, running: 3, ahead_limit_total_s: 172800,
  ahead_limit_max_s: 86400, running_left_max_s: 19800, start_eta_s: 9000, done_eta_s: 108000, jobs: [],
  checked_at: 1700000000,
})

// The tracker's sample runs.
const NOW = Date.UTC(2026, 0, 1) / 1000
const DAY_S = 86400
const TRACKER_INFO = {
  designs: [{ name: 'ChipA', saved: 1, last_at: NOW - 60 }], unsaved: 2, running: 0, run_designs: ['ChipA', 'Qubit_A'],
  pinned: null, retention_days: 30,
  categories: { schematic: 'Schematic', estimate: 'Fast estimate', em: 'Full EM', post: 'Post-processing' },
}
const TRACKER_RUNS = [
  { id: 'r1', kind: 'estimate.surface-loss', label: 'Surface loss (analytic)', category: 'estimate', design: { name: 'ChipA' },
    status: 'done', started_at: NOW - 3600, elapsed_s: 1.25, headline: [{ key: 'matrix.c_ff', value: 81.234567 }],
    saved: [], expires_at: NOW + 29.9 * DAY_S },
  { id: 'r2', kind: 'schematic.scq.spectrum', label: 'Spectrum (scqubits)', category: 'schematic', design: { name: 'Qubit_A' },
    status: 'done', started_at: NOW - 7200, elapsed_s: 0.2, headline: [], saved: [], expires_at: NOW + 29 * DAY_S },
]

// The open QPDK rules that ship with the app: the foundry, and the rule sets the DRC box offers (the checks themselves are
// refused in the demo, so there is no result to prepare).
const QPDK_FOUNDRY = { id: 'qpdk', label: 'QPDK', drc_ruleset: 'qpdk', presets: {}, builtin: true }
const QPDK_RULESETS = [
  { id: 'qpdk', label: 'QPDK (gdsfactory quantum-rf-pdk)', count: 22, locked: false, builtin: true },
]

// Exact paths (below /api, without the query) and their answers. A function gets the URL's search parameters.
const FIXTURES = {
  '/health': { ok: true },
  '/info': { app_version: 'demo', python_version: '', lan_ip: null },
  '/platform': { os: null, machine: null, aedt_supported: true, aedt_note: null, palace_via_wsl: false },
  '/foundries': { foundries: [QPDK_FOUNDRY], errors: [], folder: '' },
  '/design/current': CURRENT_DESIGN,
  '/design/sample': { path: CURRENT_DESIGN.script_path },
  '/design/states': [],
  '/layout/tools': TOOLS,
  '/layout/library/gdsfactory': LIBRARY,
  '/layout/templates': { directory: 'design_templates', templates: [] },
  '/layout/documents': { directory: 'layouts', documents: [] },
  '/sketch/list': { directory: 'custom_components', components: [] },
  '/hpc/status': HPC_STATUS,
  '/hpc/sessions': [HPC_STATUS],
  '/hpc/config': HPC_CONFIG,
  '/hpc/user-info': HPC_USER_INFO,
  '/hpc/jobs': HPC_JOBS,
  '/hpc/queue': (params) => hpcQueue(params.get('partition') || 'main', Number(params.get('cpus') || 1)),
  '/hpc/account-usage': { days: 7, accounts: {} },
  '/tracker/designs': TRACKER_INFO,
  '/tracker/runs': TRACKER_RUNS,
  '/tracker/saved': [],
  '/drc/status': { state: 'builtin', service: false, rulesets: ['qpdk'], locked_rulesets: [], alert: false, vault: null, setup: null, outdated: false },
  '/drc/rules': { name: QPDK_RULESETS[0].label, count: QPDK_RULESETS[0].count, builtin: true, service: false, locked: false },
  '/drc/rulesets': QPDK_RULESETS,
  '/assistant/status': { installed: false, account: null, config_dir: '', mcp_url: '', sessions: [], agents: [] },
  '/reports': { reports: [], sync: { configured: false, repo: null, reason: 'Not available in the static demo.' } },
  '/sim/jobs/current': null,
}

/**
 * Returns the prepared answer for a read request of the demo.
 *
 * @param {string} path The request's path with its query string, such as "/api/hpc/queue?partition=gpu&cpus=8".
 * @returns {*} The answer, or undefined when the demo has none for this path.
 */
export function fixtureFor(path) {
  const url = new URL(path, 'http://demo.invalid')
  const key = url.pathname.replace(/^\/api/, '')
  if (!Object.hasOwn(FIXTURES, key)) return undefined
  const value = FIXTURES[key]
  return typeof value === 'function' ? value(url.searchParams) : value
}
