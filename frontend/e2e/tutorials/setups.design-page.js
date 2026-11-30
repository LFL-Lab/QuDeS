// Start-state presets for the Design-page tutorials (src/tutorials/content/design-page.js).
//
// The Design page keeps its working document in localStorage ("qudes.layout.doc.v1"), so a preset puts
// the page into a state by writing that document before the first navigation (an init script that only
// fills the key when it is still empty, so a reload during a tutorial never wipes the user's work).
// Every preset also warms the backend caches the first visit pays for (engine status - Julia is probed
// once - and the component library), so a tutorial's first step does not wait on them.
import { expect } from '@playwright/test'

const KEY = 'qudes.layout.doc.v1'
const PADS = { a: { loc_W: 1, loc_H: 1 }, b: { loc_W: -1, loc_H: -1 } }
const PADS_ABC = { ...PADS, c: { loc_W: 1, loc_H: -1 } }

const inst = (id, component, o = {}) => ({ id, component, params: {}, x: 0, y: 0, rotation: 0, mirror: false, ...o })
const conn = (id, a, pa, b, pb, kind = 'snap', params = {}) => ({ id, a: { instance: a, port: pa }, b: { instance: b, port: pb }, kind, params })
const doc = (tool, instances = [], connections = [], o = {}) => ({
  tool,
  name: 'design',
  chip: { size_x: 5, size_y: 3 },
  instances,
  connections,
  ...o,
})

async function warm(page, tools = ['metal']) {
  const status = await page.request.get('/api/layout/tools', { timeout: 300_000 })
  expect(status.ok(), await status.text()).toBeTruthy()
  for (const t of tools) {
    const lib = await page.request.get(`/api/layout/library/${t}`, { timeout: 300_000 })
    expect(lib.ok(), await lib.text()).toBeTruthy()
  }
}

// `d` = the document the page starts with (null: a fresh browser, i.e. the default empty gdsfactory design).
async function seed(page, d, tools) {
  await warm(page, tools)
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

const metal = (d) => (page) => seed(page, d, ['metal'])

// Writes "tutorial_chip" (Qiskit Metal, one qubit with pads) to the layouts folder, as if the user had saved it.
async function saveSample(page) {
  const saved = doc('metal', [inst('TP1', 'TransmonPocket', { params: { connection_pads: PADS } })], [], { name: 'tutorial_chip' })
  const res = await page.request.post('/api/layout/save', { data: { doc: saved }, timeout: 120_000 })
  expect(res.ok(), await res.text()).toBeTruthy()
}

export default {
  // A fresh browser: the default engine (gdsfactory) and nothing placed.
  'design-fresh': (page) => seed(page, null, ['metal', 'gdsfactory']),
  // Qiskit Metal selected, nothing placed.
  'design-metal-empty': metal(doc('metal')),
  // Qiskit Metal with one qubit that has no pins yet.
  'design-metal-qubit': metal(doc('metal', [inst('TP1', 'TransmonPocket')])),
  // A qubit without connection pads next to a launchpad (the "give the qubit pins" start).
  'design-metal-qubit-no-pads': metal(doc('metal', [inst('TP1', 'TransmonPocket'), inst('LW1', 'LaunchpadWirebond', { x: 1.2, y: 0.6 })])),
  // A qubit with pads a and b next to a launchpad.
  'design-metal-qubit-launchpad': metal(
    doc('metal', [
      inst('TP1', 'TransmonPocket', { params: { connection_pads: PADS } }),
      inst('LW1', 'LaunchpadWirebond', { x: 1.2, y: 0.6 }),
    ]),
  ),
  // A single OpenToGround: the open end of a trace, which can be shorted to ground.
  'design-metal-open-to-ground': metal(doc('metal', [inst('OTG1', 'OpenToGround')])),
  // Two launchpads side by side, not connected / snapped together.
  'design-metal-launchpads': metal(doc('metal', [inst('LW1', 'LaunchpadWirebond'), inst('LW2', 'LaunchpadWirebond', { x: 0.8 })])),
  'design-metal-launchpads-snapped': metal(
    doc('metal', [inst('LW1', 'LaunchpadWirebond'), inst('LW2', 'LaunchpadWirebond', { x: 0.8 })], [conn('c1', 'LW1', 'tie', 'LW2', 'tie')]),
  ),
  // Two qubits facing each other, each with pads a and b, no connections.
  'design-metal-two-qubits': metal(
    doc('metal', [
      inst('TP1', 'TransmonPocket', { params: { connection_pads: PADS } }),
      inst('TP2', 'TransmonPocket', { x: 1.5, rotation: 180, params: { connection_pads: PADS } }),
    ]),
  ),
  // Two qubits with pads a, b, c; TP2 is already snapped onto TP1 (c1: TP1.b -> TP2.b).
  'design-metal-snapped-qubits': metal(
    doc(
      'metal',
      [
        inst('TP1', 'TransmonPocket', { params: { connection_pads: PADS_ABC } }),
        inst('TP2', 'TransmonPocket', { x: 1.5, y: 1, params: { connection_pads: PADS_ABC } }),
      ],
      [conn('c1', 'TP1', 'b', 'TP2', 'b')],
    ),
  ),
  // A spacer and two 500 um straights, not connected (the DeviceLayout.jl routing start).
  'design-devicelayout-parts': (page) =>
    seed(
      page,
      doc('devicelayout', [
        inst('S1', 'Spacer', { params: { dx: 1500, dy: 800 } }),
        inst('C1', 'CPWStraight', { x: 0.8, params: { length: 500 } }),
        inst('C2', 'CPWStraight', { x: 1.6, params: { length: 500 } }),
      ]),
      ['devicelayout'],
    ),
  // gdsfactory selected, nothing placed.
  'design-gdsfactory-empty': (page) => seed(page, doc('gdsfactory'), ['gdsfactory']),
  // gdsfactory with a transmon and a rectangle (pair and yes/no parameters).
  'design-gdsfactory-parts': (page) =>
    seed(page, doc('gdsfactory', [inst('DPT1', 'double_pad_transmon'), inst('R1', 'rectangle', { x: 1.6, y: 1 })]), ['gdsfactory']),
  // DeviceLayout.jl selected, nothing placed.
  'design-devicelayout-empty': (page) => seed(page, doc('devicelayout'), ['devicelayout']),
  // A machine without Julia: the engine list says DeviceLayout.jl is not available (a mocked answer, the
  // real one needs a machine without Julia).
  'design-devicelayout-missing': async (page) => {
    await seed(page, null, ['metal'])
    await page.route('**/api/layout/tools*', async (route) => {
      const res = await route.fetch()
      const body = await res.json()
      body.devicelayout = {
        ...body.devicelayout,
        available: false,
        version: null,
        note: 'Julia not found. Run `python launcher/layout_setup.py` once (it downloads Julia and installs DeviceLayout.jl; the installer does this too), or set QUDES_JULIA to a Julia 1.10+ executable and add DeviceLayout and FileIO to the project in tools/layout_env/julia.',
      }
      await route.fulfill({ response: res, json: body })
    })
  },
  // A design saved earlier ("tutorial_chip", Qiskit Metal) while the page itself starts fresh (gdsfactory, empty).
  'design-saved-design': async (page) => {
    await warm(page, ['metal', 'gdsfactory'])
    await saveSample(page)
  },
  // The Save file dialog: the user types "tutorial_chip" and confirms in the folder it opens in (the layouts folder).
  // Registered after the runner's default answer, so it wins.
  'save-dialog-tutorial-chip': async (page) => {
    await page.route('**/api/layout/pick-save', async (route) => {
      const dir = route.request().postDataJSON()?.initial_dir || (await (await page.request.get('/api/layout/documents')).json()).directory
      await route.fulfill({ json: { path: `${dir}/tutorial_chip.design.json`, directory: dir, name: 'tutorial_chip' } })
    })
  },
  // A working design in the browser (one qubit) and a saved one on disk.
  'design-metal-qubit-and-saved': async (page) => {
    await seed(page, doc('metal', [inst('TP1', 'TransmonPocket')]), ['metal'])
    await saveSample(page)
  },
}
