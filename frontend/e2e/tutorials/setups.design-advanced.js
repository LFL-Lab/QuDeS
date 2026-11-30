// Start-state presets for the advanced Design tutorials (src/tutorials/content/design-advanced.js).
//
// Same mechanism as setups.design-page.js: the Design page keeps its working document in localStorage
// ("qudes.layout.doc.v1"), so a preset writes that document before the first navigation (only while the key is
// still empty, so a reload during a tutorial never wipes the user's work) and warms the backend caches (engine
// status, component library) that the first visit would otherwise wait for.
//
// Geometry used below (Qiskit Metal, measured on the real build): a LaunchpadWirebond has one pin, "tie", 25 um
// in front of its origin, facing the way the component is rotated (0 = +x). LW1 at x = -1.5 faces right, LW2 at
// x = 1.5 rotated 180 faces left, so the two pins face each other across the chip.
import { expect } from '@playwright/test'

const KEY = 'qudes.layout.doc.v1'

const inst = (id, component, o = {}) => ({ id, component, params: {}, x: 0, y: 0, rotation: 0, mirror: false, ...o })
const route = (id, a, pa, b, pb, params = {}) => ({ id, a: { instance: a, port: pa }, b: { instance: b, port: pb }, kind: 'route', params })
const doc = (instances = [], connections = []) => ({
  tool: 'metal',
  name: 'design',
  chip: { size_x: 5, size_y: 3 },
  instances,
  connections,
})

async function seed(page, d) {
  const status = await page.request.get('/api/layout/tools', { timeout: 300_000 })
  expect(status.ok(), await status.text()).toBeTruthy()
  const lib = await page.request.get('/api/layout/library/metal', { timeout: 300_000 })
  expect(lib.ok(), await lib.text()).toBeTruthy()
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

const LW1 = inst('LW1', 'LaunchpadWirebond', { x: -1.5, y: 0 })
const LW2_ACROSS = inst('LW2', 'LaunchpadWirebond', { x: 1.5, y: 0, rotation: 180 }) // its pin faces LW1's, straight across
const LW2_OFFSET = inst('LW2', 'LaunchpadWirebond', { x: 1.5, y: 0.6, rotation: 180 }) // 0.6 mm higher: a route needs a jog

export default {
  // One launchpad, built and ready for a design-rule check. Its lead is 1 um wide with 1 um gaps, under QPDK's 2 um minimum
  // for metal width and for the slot between metal (MET.W.1 and MET.S.1).
  'adv-metal-launchpad': (page) => seed(page, doc([inst('LW1', 'LaunchpadWirebond', { params: { trace_width: '1um', trace_gap: '1um' } })])),
  // Two launchpads facing each other, 0.6 mm apart in height, nothing connected.
  'adv-metal-launchpad-pair': (page) => seed(page, doc([LW1, LW2_OFFSET])),
  // The same two launchpads joined by a route (path style) that has no waypoints yet.
  'adv-metal-route': (page) => seed(page, doc([LW1, LW2_OFFSET], [route('c1', 'LW1', 'tie', 'LW2', 'tie')])),
  // A route with four waypoints (an S bend: two horizontal runs 0.3 mm apart, joined by a vertical piece).
  'adv-metal-route-s-bend': (page) =>
    seed(
      page,
      doc(
        [LW1, LW2_OFFSET],
        [
          route('c1', 'LW1', 'tie', 'LW2', 'tie', {
            anchors: [
              [-1, 0],
              [-1, 0.3],
              [0, 0.3],
              [0, 0.6],
            ],
          }),
        ],
      ),
    ),
  // A straight route between launchpads that face each other, and a line tee waiting beside it to be put in.
  'adv-metal-route-and-tee': (page) =>
    seed(page, doc([LW1, LW2_ACROSS, inst('LT1', 'LineTee', { x: 0, y: 0.6 })], [route('c1', 'LW1', 'tie', 'LW2', 'tie')])),
  // A meander route (to a total length of 4 mm) between launchpads that face each other.
  'adv-metal-meander': (page) =>
    seed(page, doc([LW1, LW2_ACROSS], [route('c1', 'LW1', 'tie', 'LW2', 'tie', { style: 'meander', total_length: '4mm' })])),
  // An empty Qiskit Metal design (the start of the Component builder tutorials).
  'adv-metal-empty': (page) => seed(page, doc()),
  // The Component builder tutorial: an empty Metal design, and window.prompt() answering with its suggested text (what a
  // user does by clicking OK in the "Name for the parameter" box; the runner's dialog handler cannot press OK on a prompt with text).
  'adv-builder': async (page) => {
    await page.addInitScript(() => {
      window.prompt = (_message, suggested) => suggested ?? ''
    })
    await seed(page, doc())
  },
}
