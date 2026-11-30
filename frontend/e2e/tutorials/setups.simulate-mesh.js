// Start-state presets for the "Simulate: fine mesh" tutorials (content/simulate-mesh.js).
// Every preset assumes the practice chip is loaded (`setup: ['design-loaded', '<preset>', ...]`), puts
// the thing into the backend through the same endpoints the UI uses, and matches the `requires`
// message of the tutorial that lists it (what a real user is told to do by hand).
//
// Practice chip (mm, y up): Q1 at the origin, top pad x -0.2275..0.2275 / y 0.015..0.105, pocket +-0.325;
// feed CPW along y = 0 from x = -1 (chip edge) to -0.45.
import { expect } from '@playwright/test'

async function post(page, url, data) {
  const res = await page.request.post(url, { data, timeout: 120_000 })
  expect(res.ok(), `${url}: ${await res.text()}`).toBeTruthy()
  return res.json().catch(() => null)
}

// The full-chip design as the backend holds it now.
async function design(page) {
  const res = await page.request.get('/api/design/current')
  expect(res.ok()).toBeTruthy()
  const j = await res.json()
  return j.full_design ?? j.design
}

function shapeId(d, component, element) {
  const s = d.shapes.find((x) => x.component === component && x.element === element)
  if (!s) throw new Error(`practice chip has no shape ${component}.${element}`)
  return s.id
}

// Same stripping the app does before it saves the ports list (derived fields are recomputed).
const cleanPort = ({ polygon: _p, line: _l, error: _e, ...rest }) => rest

async function addPort(page, port) {
  const d = await design(page)
  await post(page, '/api/design/ports', { ports: [...(d.ports ?? []).map(cleanPort), port] })
}

// Lumped port "Port1" drawn from the top pad (-0.1, 0.06) up to the ground (-0.1, 0.3).
async function lumpedPort(page) {
  await addPort(page, { id: 'p1', name: 'Port1', kind: 'lumped', method: 'line', a: [-0.1, 0.06], b: [-0.1, 0.3], width_um: 10, layer: 1 })
}

// Wave port "Port2" on the feed's end at the chip edge (-1, 0).
async function wavePort(page) {
  const d = await design(page)
  const id = `p${(d.ports ?? []).length + 1}`
  const prop = await post(page, '/api/design/ports/propose', { kind: 'wave', edge: [[-1, -0.005], [-1, 0.005]], at: [-1, 0], layer: 1, source: 'metal' })
  await addPort(page, { ...prop, id, name: `Port${id.slice(1)}` })
}

// Junction wire "wire1" from the pad up into the ground plane and junction "JJ1" on it.
async function junction(page) {
  await post(page, '/api/design/junctions', {
    wires: [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0.06], [0, 0.45]] }],
    points: [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.255], length_um: 2 }],
  })
}

// Open end "open1" on the end of the feed at the chip edge.
async function openEnd(page) {
  const prop = await post(page, '/api/design/open-ends/propose', { edge: [[-1, -0.005], [-1, 0.005]], layer: 1 })
  await post(page, '/api/design/open-ends', { ends: [{ ...prop, id: 'o1', name: 'open1' }] })
}

// Fine-mesh rules from the backend's proposals, numbered like the app does (m1.., mesh1..).
async function addRules(page, proposals) {
  const rules = proposals.flat().map((r, i) => ({ ...r, id: `m${i + 1}`, name: `mesh${i + 1}` }))
  await post(page, '/api/design/mesh-rules', { rules })
}

export default {
  // One fine-mesh rule on Q1's top pad (what "Refine the mesh of a qubit or a pad" ends with).
  'mesh-pad-rule': async (page) => {
    const d = await design(page)
    await addRules(page, [await post(page, '/api/design/mesh-rules/propose', { shape_ids: [shapeId(d, 'Q1', 'pad_top')] })])
  },
  // A lumped port "Port1" from the top pad up to the ground plane (Ports tool, Lumped port).
  'mesh-lumped-port': lumpedPort,
  // A wave port on the feed's end at the chip edge (Ports tool, Wave port).
  'mesh-wave-port': wavePort,
  // A junction wire from the pad into the ground plane with a junction point on it (Junctions tool).
  'mesh-junction': junction,
  // The feed's end left open to ground (Open end tool).
  'mesh-open-end': openEnd,
  // Three rules of different kinds, as a finished "different objects" exercise leaves them:
  // metal (Q1 pad_top), gap (Q1's pocket) and port (lumped Port1, which this preset adds too).
  'mesh-three-rules': async (page) => {
    await lumpedPort(page)
    const d = await design(page)
    await addRules(page, [
      await post(page, '/api/design/mesh-rules/propose', { shape_ids: [shapeId(d, 'Q1', 'pad_top')] }),
      await post(page, '/api/design/mesh-rules/propose', { shape_ids: [shapeId(d, 'Q1', 'rect_pk')] }),
      await post(page, '/api/design/mesh-rules/propose', { shape_ids: [], objects: [['port', 'p1']] }),
    ])
  },
}
