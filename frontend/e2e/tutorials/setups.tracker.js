// Start-state presets for the Simulation Tracker tutorials (content/tracker.js).
//
// The tracker records every simulation run the backend makes. These presets make real runs - small scqubits analyses
// of a transmon on the Schematic page's backend, a second each, nothing in AEDT or Palace - through the same endpoints
// the page uses, so the tracker lists them exactly as it lists a user's own runs.
//
//   tracker-runs   three unsaved runs: a failed spectrum (EJ typed as "lots"), a spectrum and a coherence estimate
//   tracker-saved  the same runs, and the spectrum saved (results only) under the design Tutorial_chip as
//                  "Transmon levels (tutorial)"
import { expect } from '@playwright/test'

const transmon = (EJ) => ({
  engine: 'scq',
  name: 'tracker_tutorial',
  settings: { diag: 'default' },
  components: [{ id: 'Q1', type: 'transmon', x: 0, y: 0, rotation: 0, mirror: false, params: { EJ, EC: '0.25', ng: '0.0', ncut: '30', truncated_dim: '10' } }],
  wires: [],
})

async function scq(page, name, doc, options) {
  const res = await page.request.post(`/api/schematic/scq/${name}`, { data: { doc, target: 'Q1', options }, timeout: 180_000 })
  expect(res.ok(), await res.text()).toBeTruthy()
  return res.json()
}

async function makeRuns(page) {
  const bad = await scq(page, 'spectrum', transmon('lots'), { evals: 6, labeling: 'DE' })
  expect(bad.ok, 'the spectrum with EJ "lots" should fail').toBeFalsy()
  const good = await scq(page, 'spectrum', transmon('20'), { evals: 6, labeling: 'DE' })
  expect(good.ok, good.error).toBeTruthy()
  const coherence = await scq(page, 'coherence', transmon('20'), {
    channels: [{ name: 't1_capacitive', params: {} }, { name: 'tphi_1_over_f_cc', params: {} }],
    levels: [0, 1],
    total: true,
  })
  expect(coherence.ok, coherence.error).toBeTruthy()
}

export default {
  'tracker-runs': makeRuns,
  async 'tracker-saved'(page) {
    await makeRuns(page)
    const latest = await page.request.get('/api/tracker/runs/latest?kind=schematic.scq.spectrum')
    expect(latest.ok(), await latest.text()).toBeTruthy()
    const run = await latest.json()
    expect(run?.status).toBe('done')
    const res = await page.request.post(`/api/tracker/runs/${run.id}/save`, {
      data: { mode: 'results', design: 'Tutorial_chip', title: 'Transmon levels (tutorial)', notes: '', keys: null },
    })
    expect(res.ok(), await res.text()).toBeTruthy()
  },
}
