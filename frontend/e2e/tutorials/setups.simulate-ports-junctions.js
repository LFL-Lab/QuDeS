// Start-state presets for the "Simulate: ports, open ends and junctions" tutorials. They put a port, an open
// end or a junction into the loaded practice chip through the backend API (what the prerequisite tutorial would
// have drawn), so a tutorial about EDITING one does not have to repeat the drawing. Each tutorial that uses one
// also lists the same state in its `requires`, so a real user is told how to reach it.
//
// All of them need the practice chip: list 'design-loaded' first in `setup`.
import { expect } from '@playwright/test'

async function post(page, url, body) {
  const res = await page.request.post(url, { data: body })
  expect(res.ok(), `${url}: ${await res.text()}`).toBeTruthy()
  return res.json()
}

// The wire the tutorials draw (from Q1's top pad into the ground plane) and the junction placed on it.
const WIRE = { id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0.06], [0, 0.45]] }
const POINT = { id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.255], length_um: 2 }

const VIEWER_KEY = 'ansysSim.designViewer.v1'

export default {
  // The settings panel starts on the Build & results tab, so that a step "open the X tab" is a real step
  // (a tab that is already open would complete it before the user does anything).
  'pj-tab-build': async (page) => {
    await page.addInitScript((key) => {
      try {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ simTab: 'build', simCollapsed: false }))
      } catch {
        // storage blocked: the default tab applies
      }
    }, VIEWER_KEY)
  },
  // A lumped port drawn from Q1's top pad to the ground plane above it (Port1, 10 um wide).
  'port-lumped-drawn': async (page) => {
    await post(page, '/api/design/ports', {
      ports: [{ id: 'p1', name: 'Port1', kind: 'lumped', method: 'line', a: [0, 0.06], b: [0, 0.45], width_um: 10, layer: 1 }],
    })
  },
  // A wave port on the end of the feed line at the left edge of the chip (Port1).
  'port-wave': async (page) => {
    const proposed = await post(page, '/api/design/ports/propose', {
      kind: 'wave', edge: [[-1, -0.005], [-1, 0.005]], at: [-1, 0], layer: 1, source: 'metal',
    })
    await post(page, '/api/design/ports', { ports: [{ ...proposed, id: 'p1', name: 'Port1' }] })
  },
  // Two ports: a wave port on the end of the feed line (Port1) and a lumped port drawn from the top pad (Port2).
  'ports-wave-and-lumped': async (page) => {
    const wave = await post(page, '/api/design/ports/propose', {
      kind: 'wave', edge: [[-1, -0.005], [-1, 0.005]], at: [-1, 0], layer: 1, source: 'metal',
    })
    await post(page, '/api/design/ports', {
      ports: [
        { ...wave, id: 'p1', name: 'Port1' },
        { id: 'p2', name: 'Port2', kind: 'lumped', method: 'line', a: [0, 0.06], b: [0, 0.45], width_um: 10, layer: 1 },
      ],
    })
  },
  // Ports that the simulated region makes invalid: a wave port on the bare chip outline (Port1) and a lumped
  // port (Port2), after the region was restricted to Q1 alone - both rows get a red error.
  'ports-region-errors': async (page) => {
    const wave = await post(page, '/api/design/ports/propose', {
      kind: 'wave', edge: [[-1, -1], [-1, 1]], at: [-1, 0.5], layer: 1, source: 'chip',
    })
    await post(page, '/api/design/ports', {
      ports: [
        { ...wave, id: 'p1', name: 'Port1' },
        { id: 'p2', name: 'Port2', kind: 'lumped', method: 'line', a: [0, 0.06], b: [0, 0.45], width_um: 10, layer: 1 },
      ],
    })
    await post(page, '/api/design/region', { region: { method: 'objects', components: ['Q1'] } })
  },
  // The wire and a junction on it (JJ1, single, default Lj / Cj).
  'junction-placed': async (page) => {
    await post(page, '/api/design/junctions', { wires: [WIRE], points: [POINT] })
  },
  // The feed line's end on the chip edge, left open to ground (open1).
  'open-end': async (page) => {
    const open = await post(page, '/api/design/open-ends/propose', { edge: [[-1, -0.005], [-1, 0.005]], layer: 1 })
    await post(page, '/api/design/open-ends', { ends: [{ ...open, id: 'o1', name: 'open1' }] })
  },
}
