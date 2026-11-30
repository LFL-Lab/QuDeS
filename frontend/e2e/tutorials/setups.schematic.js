// Start-state presets for the Schematic tutorials (content/schematic.js).
//
// The Schematic page keeps each engine's circuit in localStorage, so a preset seeds that store before the first
// navigation (once per browser session, like e2e/schematic.spec.js does) and the page opens with the circuit in place.
// scikit-rf is solved by the REAL backend. Julia / JosephsonCircuits.jl may be missing or take minutes to start on
// a machine, so the harmonic-balance routes (status, solve, pump-sweep) are answered with a fixed, realistic result
// (a JPA with about 13 dB of gain at the pump); everything else, including the document files, is real.
//
//   schematic-series-r       scikit-rf: P1 - R1 (50 ohm) - P2, wired, sweep 1-10 GHz with 11 points
//   schematic-parts-unwired  the same three parts placed, no wires
//   schematic-transmon       a transmon island coupled to a port (for the junction modes)
//   schematic-bad-value      series-r with the resistance typed as "lots"
//   schematic-touchstone     empty sheet; the file dialog is answered with a 2-port 1 pF series capacitor (.s2p)
//   schematic-jc-jpa         JosephsonCircuits tab with the example JPA, harmonic balance answered by a mock
//   schematic-jc-pumpless    the same JPA without a pump tone
//   schematic-jc-transformer JosephsonCircuits tab: two inductors, a resistor and a port, no mutual inductance yet
import fs from 'node:fs'
import path from 'node:path'
import { scratchDir } from '../pages-helpers.js'

const comp = (id, type, x, y, params = {}, rotation = 0) => ({ id, type, x, y, rotation, mirror: false, params })
const wire = (id, a, b) => ({ id, a: { component: a[0], terminal: a[1] }, b: { component: b[0], terminal: b[1] }, route: 'hv' })
const SUBSTRATE = { h: '500', eps_r: '11.45', t: '200', tand: '0' }
const sweep = (start, stop, points) => ({ start, stop, points, scale: 'linear' })

export const SERIES_R = {
  engine: 'skrf',
  name: 'series_r',
  substrate: SUBSTRATE,
  sweep: sweep('1', '10', '11'),
  components: [comp('P1', 'port', 0, 0, { num: '1', z0: '50' }), comp('R1', 'resistor', 120, 0, { r: '50' }), comp('P2', 'port', 260, 0, { num: '2', z0: '50' })],
  wires: [wire('w1', ['P1', 'p'], ['R1', '1']), wire('w2', ['R1', '2'], ['P2', 'p'])],
}

const TRANSMON = {
  engine: 'skrf',
  name: 'transmon',
  substrate: SUBSTRATE,
  sweep: sweep('1', '10', '19'),
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('Cc', 'capacitor', 120, 0, { c: '5', tand: '0' }),
    comp('Cs', 'capacitor', 260, 120, { c: '80', tand: '0' }, 90),
    comp('J1', 'jj', 340, 120, { ic: '30', cj: '2' }, 90),
    comp('G1', 'ground', 260, 220),
    comp('G2', 'ground', 340, 220),
  ],
  wires: [
    wire('w1', ['P1', 'p'], ['Cc', '1']),
    wire('w2', ['Cc', '2'], ['Cs', '1']),
    wire('w3', ['Cc', '2'], ['J1', '1']),
    wire('w4', ['Cs', '2'], ['G1', 'g']),
    wire('w5', ['J1', '2'], ['G2', 'g']),
  ],
}

// The example JPA of JosephsonCircuits.jl: Lj = 1 nH, Cj = 1 pF, 100 fF to a 50 ohm port, pumped at 4.75001 GHz.
const JPA_HB = {
  signal: { start: '4.7', stop: '4.8', points: '51' },
  pumps: [{ freq: '4.75001', port: '1', power: '-120.97963096' }],
  dc: { port: '1', current: '0' },
  npump: '20',
  nmod: '10',
  mixing: 'four',
}
const JPA = {
  engine: 'jc',
  name: 'jpa',
  hb: JPA_HB,
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('Cc', 'capacitor', 120, 0, { c: '100', tand: '0' }),
    comp('J1', 'jj', 260, 80, { ic: '329.1059', cj: '1000' }, 90),
    comp('G1', 'ground', 260, 160),
  ],
  wires: [wire('w1', ['P1', 'p'], ['Cc', '1']), wire('w2', ['Cc', '2'], ['J1', '1']), wire('w3', ['J1', '2'], ['G1', 'g'])],
}

const TRANSFORMER = {
  engine: 'jc',
  name: 'xfmr',
  hb: { ...JPA_HB, pumps: [], signal: { start: '2', stop: '9', points: '8' }, npump: '4', nmod: '3' },
  components: [
    comp('P1', 'port', 0, 0, { num: '1', z0: '50' }),
    comp('L1', 'inductor', 120, 0, { l: '5', tand: '0' }),
    comp('G1', 'ground', 240, 40),
    comp('L2', 'inductor', 120, 140, { l: '7', tand: '0' }),
    comp('R1', 'resistor', 240, 140, { r: '12' }),
    comp('G2', 'ground', 340, 180),
    comp('G3', 'ground', 20, 180),
  ],
  wires: [
    wire('w1', ['P1', 'p'], ['L1', '1']),
    wire('w2', ['L1', '2'], ['G1', 'g']),
    wire('w3', ['L2', '1'], ['G3', 'g']),
    wire('w4', ['L2', '2'], ['R1', '1']),
    wire('w5', ['R1', '2'], ['G2', 'g']),
  ],
}

const KEY = { skrf: 'qudes.schematic.skrf.doc.v1', jc: 'qudes.schematic.jc.doc.v1' }

// Put `doc` in the engine's browser store and make that engine the one in front (once per browser session, so a
// reload or a `goto` in the middle of a tutorial sees what the page itself stored).
async function seed(page, engine, doc) {
  await page.addInitScript(
    ([stored, key, which]) => {
      if (sessionStorage.getItem('tutorial-seeded')) return
      sessionStorage.setItem('tutorial-seeded', '1')
      if (stored) localStorage.setItem(key, JSON.stringify(stored))
      localStorage.setItem('qudes.schematic.engine.v1', which)
    },
    [doc ?? null, KEY[engine], engine],
  )
}

// ---- JosephsonCircuits.jl answers (the same shapes the real backend sends)
const FREQ = Array.from({ length: 51 }, (_, k) => 4.7 + k * 0.002)
const MAGS = FREQ.map((f) => 0.9 + 3.6 * Math.exp(-(((f - 4.75) / 0.012) ** 2))) // a gain peak at the pump
const SOLVED = {
  ok: true,
  pumped: true,
  freq_ghz: FREQ,
  ports: [{ id: 'P1', z0: 50 }],
  pumps: [{ freq_ghz: 4.75001, port: 1, dbm: -120.97963, current_ua: 0.0113 }],
  modes: [[0], [2], [-2]],
  signal_mode: [0],
  s_re: [[MAGS.map((m) => -m)]],
  s_im: [[MAGS.map(() => 0)]],
  conversion: [{ mode: [-2], s_re: [[MAGS.map((m) => 0.3 * m)]], s_im: [[MAGS.map(() => 0)]] }],
  qe: [[FREQ.map(() => 1)]],
  cm: [FREQ.map(() => 1)],
  junction_drive: [{ id: 'J1', name: 'Lj1', phase: [0.2908] }],
  warnings: [],
  version: '0.5.4',
}
const POWERS = Array.from({ length: 15 }, (_, k) => -137 + k * 2)
const SWEPT = {
  ok: true,
  signal_ghz: 4.75,
  tone: 1,
  power_dbm: POWERS,
  current_ua: POWERS.map((p) => Math.sqrt((8 * 1e-3 * 10 ** (p / 10)) / 50) * 1e6),
  ports: [{ id: 'P1', z0: 50 }],
  s_re: [[POWERS.map((p) => -(1 + 4 * Math.exp(-(((p + 125) / 5) ** 2))))]],
  s_im: [[POWERS.map(() => 0)]],
  junction_phase: { J1: POWERS.map((p) => 0.0016 * 10 ** ((p + 137) / 20)) },
  warnings: [],
}

async function mockJulia(page) {
  await page.route('**/api/schematic/jc/status', (r) => r.fulfill({ json: { available: true, version: 'JosephsonCircuits 0.5.4', note: null } }))
  await page.route('**/api/schematic/jc/solve', (r) => r.fulfill({ json: SOLVED }))
  await page.route('**/api/schematic/jc/pump-sweep', (r) => r.fulfill({ json: SWEPT }))
}

export default {
  'schematic-series-r': (page) => seed(page, 'skrf', SERIES_R),
  'schematic-parts-unwired': (page) => seed(page, 'skrf', { ...SERIES_R, name: 'unwired', wires: [] }),
  'schematic-transmon': (page) => seed(page, 'skrf', TRANSMON),
  'schematic-bad-value': (page) => seed(page, 'skrf', { ...SERIES_R, components: SERIES_R.components.map((c) => (c.id === 'R1' ? { ...c, params: { r: 'lots' } } : c)) }),
  // A 2-port .s2p of a series 1 pF between the ports, 1-12 GHz, answered when the Touchstone dialog opens.
  async 'schematic-touchstone'(page) {
    const rows = []
    for (let i = 0; i <= 22; i++) {
      const f = 1 + i * 0.5
      const x = 100 * 2 * Math.PI * f * 1e9 * 1e-12
      const den = 1 + x * x
      const [s11re, s11im, s21re, s21im] = [1 / den, -x / den, (x * x) / den, x / den]
      rows.push(`${f} ${s11re} ${s11im} ${s21re} ${s21im} ${s21re} ${s21im} ${s11re} ${s11im}`)
    }
    const file = path.join(scratchDir('schematic-tutorial'), 'cap.s2p')
    fs.writeFileSync(file, `# GHz S RI R 50\n${rows.join('\n')}\n`)
    await page.route('**/api/schematic/skrf/pick-touchstone', (r) =>
      r.fulfill({ json: { path: file, name: 'cap', nports: 2, points: 23, f_start_ghz: 1, f_stop_ghz: 12 } }),
    )
    await seed(page, 'skrf', null)
  },
  async 'schematic-jc-jpa'(page) {
    await mockJulia(page)
    await seed(page, 'jc', JPA)
  },
  async 'schematic-jc-pumpless'(page) {
    await mockJulia(page)
    await seed(page, 'jc', { ...JPA, hb: { ...JPA_HB, pumps: [] } })
  },
  'schematic-jc-transformer': (page) => seed(page, 'jc', TRANSFORMER),
  // scqubits runs on the real backend (it is part of the app's Python environment).
  async 'schematic-scq-empty'(page) {
    await warmScq(page)
    await seedScq(page, null, 'skrf')
  },
  async 'schematic-scq-transmon'(page) {
    await warmScq(page)
    await seedScq(page, SCQ_TRANSMON)
  },
  async 'schematic-scq-qubit-resonator'(page) {
    await warmScq(page)
    await seedScq(page, SCQ_QUBIT_RESONATOR)
  },
}

// ---- scqubits engine
//   schematic-scq-empty            scikit-rf tab in front, an empty scqubits sheet behind its tab
//   schematic-scq-transmon         scqubits tab: one Transmon Q1 (EJ 20 GHz, EC 0.25 GHz)
//   schematic-scq-qubit-resonator  scqubits tab: Transmon Q1 and Oscillator R1 (7 GHz), not coupled yet
const SCQ_Q1 = comp('Q1', 'transmon', 0, 0, { EJ: '20', EC: '0.25', ng: '0.0', ncut: '30', truncated_dim: '10' })
const SCQ_TRANSMON = { engine: 'scq', name: 'transmon', settings: { diag: 'default' }, components: [SCQ_Q1], wires: [] }
const SCQ_QUBIT_RESONATOR = {
  engine: 'scq',
  name: 'qubit_resonator',
  settings: { diag: 'default' },
  components: [SCQ_Q1, comp('R1', 'oscillator', 360, 0, { E_osc: '7', l_osc: '1', truncated_dim: '6' })],
  wires: [],
}

// The first scqubits request of a backend imports scqubits (several seconds): do it before the tutorial starts, with
// a description of the sheet (not recorded as a run).
async function warmScq(page) {
  const res = await page.request.post('/api/schematic/scq/describe', { data: { doc: SCQ_TRANSMON, target: null, options: {} }, timeout: 180_000 })
  if (!res.ok()) throw new Error(`scqubits describe failed: ${await res.text()}`)
}

// The scqubits document in its store (none: an empty sheet) and the engine in front.
async function seedScq(page, doc, front = 'scq') {
  await page.addInitScript(
    ([stored, which]) => {
      if (sessionStorage.getItem('tutorial-seeded')) return
      sessionStorage.setItem('tutorial-seeded', '1')
      if (stored) localStorage.setItem('qudes.schematic.scq.doc.v1', JSON.stringify(stored))
      localStorage.setItem('qudes.schematic.engine.v1', which)
    },
    [doc ?? null, front],
  )
}
