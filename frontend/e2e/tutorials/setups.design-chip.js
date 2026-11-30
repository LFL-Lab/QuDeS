// Start-state presets for the Design tutorials about templates, chip stacks and the ground plane
// (src/tutorials/content/design-chip.js).
//
// Same mechanism as setups.design-page.js: the Design page keeps its working document in localStorage
// ("qudes.layout.doc.v1"), so a preset writes that document before the first navigation (only while the key is still
// empty, so a reload during a tutorial never wipes the user's work) and warms the backend caches (engine status,
// component library) that the first visit would otherwise wait for. Everything uses Qiskit Metal. The stack tutorials use
// the made-up example foundry of docs/foundry (its Stack presets and bump rules), copied into the e2e backend's foundry
// folder (QUDES_FOUNDRIES in playwright.config.js, empty otherwise).
//
// Two features write outside the e2e scratch folders or need data the test machine does not have, so they are answered
// here the way the backend would answer:
//  * templates live in the repository's design_templates folder (the e2e backend has no override for it): Save as
//    template, the template list, opening and deleting one are kept in memory for the run; the templates already in
//    the folder are still listed and opened for real;
//  * the SQuADDS database is a download the test machine does not have: its status says it is there, and a query
//    answers with designs taken from the app's own SQuADDS tests (src/components/SquaddsDialog.test.jsx and
//    backend/tests/unit/test_squadds_to_design.py). Placing the chosen design (/api/squadds/to-design) is the real
//    backend, which needs no database.
import fs from 'node:fs'
import path from 'node:path'
import { expect } from '@playwright/test'

const KEY = 'qudes.layout.doc.v1'

// The app ships no bump or hardstop shape: until the user draws IndiumBump / HardStop in the Component Builder (Define
// shape in the Chip stack panel), the sizes typed in the panel are used, and the tutorials teach typing them. The e2e
// components folder starts without one (e2e/components.js).
const inst = (id, component, o = {}) => ({ id, component, params: {}, x: 0, y: 0, rotation: 0, mirror: false, ...o })
const doc = (instances = [], o = {}) => ({ tool: 'metal', name: 'design', chip: { size_x: 5, size_y: 5 }, instances, connections: [], ...o })
// every size of a stack is the user's (there are no built-in ones): the chips here carry the ones a user would have typed
const chip = (id, o = {}) => ({ id, name: '', size_x: 5, size_y: 5, thickness: 0.5, material: 'silicon', flipped: false, dx: 0, dy: 0, gap: 0, ...o })
// a flip chip with hand-typed example sizes (Level 1, 6 x 6 mm, face up, under Level 2, 5 x 5 mm, face down, both
// 0.5 mm thick) and the 12 um gap the stack tutorial types; the example foundry's Stack preset makes 6 x 6 and 6 x 4 mm
const FLIP = [chip('chip1', { size_x: 6, size_y: 6 }), chip('chip2', { size_x: 5, size_y: 5, flipped: true, gap: 0.012 })]
const stacked = (instances, o = {}) =>
  doc(instances.map((i) => ({ ...i, chip: i.chip ?? 'chip1' })), { foundry: 'example', chip: { size_x: 6, size_y: 6 }, stack: FLIP, ...o })

// The example profile (docs/foundry/example.json): a 6 x 6 mm chip, a flip chip of 6 x 4 mm over it, bumps 25 um apart
// and 250 um corner zones. The app ships only the QPDK foundry, so the e2e backend has no other until a setup copies this one in.
function shipExampleFoundry() {
  const port = process.env.E2E_API_PORT || 8867
  const into = path.resolve('..', 'user_data', 'e2e', `foundries-${port}`)
  fs.mkdirSync(into, { recursive: true })
  fs.copyFileSync(path.resolve('..', 'docs', 'foundry', 'example.json'), path.join(into, 'example.json'))
}

async function warm(page) {
  shipExampleFoundry()
  const status = await page.request.get('/api/layout/tools', { timeout: 300_000 })
  expect(status.ok(), await status.text()).toBeTruthy()
  const lib = await page.request.get('/api/layout/library/metal', { timeout: 300_000 })
  expect(lib.ok(), await lib.text()).toBeTruthy()
}

async function seed(page, d) {
  await warm(page)
  if (!d) return
  await page.addInitScript(
    ([k, v]) => {
      try {
        if (!localStorage.getItem(k)) localStorage.setItem(k, v)
      } catch {
        // storage blocked: the page just starts empty
      }
    },
    [KEY, JSON.stringify(d)],
  )
}

const PADS = { a: { loc_W: 1, loc_H: 1 }, b: { loc_W: -1, loc_H: -1 } }
const QUBIT_AND_LAUNCHPAD = [inst('TP1', 'TransmonPocket', { params: { connection_pads: PADS } }), inst('LW1', 'LaunchpadWirebond', { x: 1.2, y: 0.6 })]

// ---- templates, kept in memory for the run (the real folder is the repository's design_templates)
async function mockTemplates(page) {
  const saved = new Map() // name -> document
  let folder = null
  const real = async () => {
    const res = await page.request.get('/api/layout/templates')
    const body = await res.json()
    folder ??= body.directory
    return body
  }
  await page.route('**/api/layout/templates', async (route) => {
    const body = await real()
    const mine = [...saved.entries()].map(([name, d]) => ({ name, tool: d.tool, chips: d.stack?.length || 1, modified: Date.now() / 1000 }))
    const names = new Set(mine.map((t) => t.name))
    const all = [...body.templates.filter((t) => !names.has(t.name)), ...mine].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
    await route.fulfill({ json: { directory: body.directory, templates: all } })
  })
  await page.route('**/api/layout/templates/save', async (route) => {
    const { doc: d, name, overwrite } = route.request().postDataJSON()
    if (folder === null) await real()
    if (saved.has(name) && !overwrite) return route.fulfill({ status: 409, json: { detail: `There is a template ${name} already` } })
    saved.set(name, { ...d, name })
    return route.fulfill({ json: { path: `${folder}\\${name}.design.json` } })
  })
  await page.route('**/api/layout/templates/open', async (route) => {
    const { name } = route.request().postDataJSON()
    if (!saved.has(name)) return route.continue()
    return route.fulfill({ json: { ...saved.get(name), name: '' } })
  })
  await page.route('**/api/layout/templates/delete', async (route) => {
    const { name } = route.request().postDataJSON()
    if (!saved.has(name)) return route.fulfill({ status: 404, json: { detail: `There is no template ${name}` } })
    saved.delete(name)
    return route.fulfill({ json: { deleted: `${folder}\\${name}.design.json` } })
  })
  // "Save this design as a template. Its name ...": the user types qubit_launchpad and clicks OK
  await page.addInitScript(() => {
    const ask = window.prompt
    window.prompt = (message, suggested) => (/as a template/.test(String(message)) ? 'qubit_launchpad' : ask.call(window, message, suggested))
  })
}

// ---- SQuADDS: the database is "there", queries answer with designs from the app's own tests
const CLAW = { connector_type: '0', claw_length: '190.5um', ground_spacing: '10um', claw_width: '15um', claw_gap: '5.1um', claw_cpw_length: '0um', claw_cpw_width: '0um', connector_location: '90' }
const SQ_DESIGN = {
  qubit: { cross_width: '30um', cross_length: '210.5um', cross_gap: '30um', claw: CLAW },
  claw: null,
  coupler: {
    type: 'CLT',
    component: 'CoupledLineTee',
    options: { prime_width: '11.7um', prime_gap: '5.1um', second_width: '11.7um', second_gap: '5.1um', coupling_space: '7.9um', coupling_length: '231um', down_length: '50um', open_termination: false },
  },
  resonator: { total_length: '3922um', trace_width: '11.7um', trace_gap: '5.1um', fillet: '49.9um', meander_spacing: '100um', lead: '50um' },
  Lj_nH: 13.3,
}
const SQ_ROWS = [
  { id: '16535', params: { qubit_frequency_GHz: 3.8365, anharmonicity_MHz: -182.1, cavity_frequency_GHz: 6.429, kappa_kHz: 128.2, g_MHz: 67.6, Lj_nH: 13.31 } },
  { id: '9252', params: { qubit_frequency_GHz: 4.0487, anharmonicity_MHz: -214.6, cavity_frequency_GHz: 6.112, kappa_kHz: 109.4, g_MHz: 73.9, Lj_nH: 12.87 } },
]

async function mockSquadds(page) {
  await page.route('**/api/squadds/status', async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    await route.fulfill({ json: { ...body, downloaded: true, download_bytes: 0, download: { state: 'idle' }, worker: { state: 'ready' } } })
  })
  await page.route('**/api/squadds/warm', (route) => route.fulfill({ json: { state: 'ready' } }))
  await page.route('**/api/squadds/query', async (route) => {
    const { system, targets, num_top: n } = route.request().postDataJSON()
    const rows = SQ_ROWS.slice(0, Math.max(1, Number(n) || 1)).map((r) => ({
      ...r,
      error: Object.fromEntries(Object.entries(targets).map(([k, v]) => [k, r.params[k] != null && v ? (r.params[k] - v) / Math.abs(v) : null])),
      design: SQ_DESIGN,
    }))
    const interpolated = system === 'qubit_cavity' ? { id: 'interpolated', design: SQ_DESIGN, method: 'SQuADDS ScalingInterpolator: the closest qubit-claw design scaled to the anharmonicity and g, the closest resonator to the frequency and kappa' } : null
    await route.fulfill({ json: { system, targets, metric: 'Euclidean', rows, interpolated, ranges: { qubit_frequency_GHz: [2.78, 6.11], g_MHz: [10.5, 132.9] }, outside: [], size: 22196, notes: [] } })
  })
}

export default {
  // A qubit with two pads and a launchpad (Qiskit Metal), and the template folder kept in memory.
  'chip-templates': async (page) => {
    await mockTemplates(page)
    await seed(page, doc(QUBIT_AND_LAUNCHPAD))
  },
  // One launchpad on a single chip (the start of a stack, flux holes and the etch bias).
  'chip-single-launchpad': (page) => seed(page, doc([inst('LW1', 'LaunchpadWirebond', { x: -1.5 })], { foundry: 'example' })),
  // A flip chip (Level 1 under a face-down Level 2) with a launchpad on Level 1, no bumps yet.
  'chip-flip-stack': (page) => seed(page, stacked([inst('LW1', 'LaunchpadWirebond')])),
  // The same flip chip with an indium bump and a hardstop between the chips, with the sizes the bump tutorial types (a 24 um
  // round bump on a 36 um UBM square, an 80 um square hardstop with a 120 um clearance).
  'chip-flip-stack-fixtures': (page) =>
    seed(
      page,
      stacked([inst('LW1', 'LaunchpadWirebond')], {
        fixtures: [
          { id: 'B1', kind: 'bump', shape: 'round', x: 0.8, y: 0.5, size: 0.024, chip: 'chip1' },
          { id: 'H1', kind: 'hardstop', shape: 'square', x: -0.8, y: -0.8, size: 0.08, chip: 'chip1' },
        ],
        bump_pads: { middle: 0.036 },
        hardstop_clearance: 0.12,
      }),
    ),
  // Two launchpads stacked so close that a 0.5 um strip of ground is left between their cut-outs (Check ground finds it).
  'chip-ground-sliver': (page) => seed(page, doc([inst('LW1', 'LaunchpadWirebond'), inst('LW2', 'LaunchpadWirebond', { y: 0.1965 })])),
  // An empty Qiskit Metal design and a SQuADDS database that answers (see above).
  'chip-squadds': async (page) => {
    await mockSquadds(page)
    await seed(page, doc())
  },
}
