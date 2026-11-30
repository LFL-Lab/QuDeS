// Start-state presets of the "Modules: capacitance with QCap" tutorials (content/modules-capacitance.js).
//
// Everything here is real: the Design tab's document is a Qiskit Metal TransmonPocket built by the real backend, the
// QCap model files and the dataset tables are downloaded from the Hugging Face Hub by the app's own download (into the
// e2e backend's scratch data folder), and QCap runs in its worker. The presets only do ahead of time what the user
// would wait for (the downloads, the first QCap run that compiles the solver), so the tour's own clicks answer within
// the runner's 15 s per step; the download steps of the tutorials are then already satisfied and skipped.
//
//   qcap-design-ready    the Design tab holds TP1 (a TransmonPocket with pads a and b), the models are downloaded and
//                        QCap has solved TP1 at the margins the tutorial uses (200 and 400 um), so its answers are cached
//   qcap-dataset-ready   the models and the dataset tables are downloaded, and QCap has solved DATASET_DESIGN once
import { expect } from '@playwright/test'

const KEY = 'qudes.layout.doc.v1'
const PADS = { a: { loc_W: 1, loc_H: 1 }, b: { loc_W: -1, loc_H: -1 } }
export const QCAP_DOC = {
  tool: 'metal',
  name: 'design',
  chip: { size_x: 5, size_y: 3 },
  instances: [{ id: 'TP1', component: 'TransmonPocket', params: { connection_pads: PADS }, x: 0, y: 0, rotation: 0, mirror: false }],
  connections: [],
}
// the first TransmonPocket of the validation split (the database tutorial opens it)
export const DATASET_DESIGN = 'ref/exp14/q3d_cap_0183'

async function download(page, what) {
  const present = (s) => (what === 'models' ? s.models.every((m) => m.present) : s.dataset.present)
  let st = await (await page.request.get('/api/qcap/status')).json()
  if (present(st)) return
  const res = await page.request.post('/api/qcap/download', { data: { what } })
  expect(res.ok(), await res.text()).toBeTruthy()
  const t0 = Date.now()
  while (Date.now() - t0 < 240_000) {
    await page.waitForTimeout(1000)
    st = await (await page.request.get('/api/qcap/status')).json()
    const dl = what === 'models' ? st.models_download : st.dataset.download
    if (dl.state !== 'running') {
      expect(dl.state, dl.error ?? '').toBe('done')
      expect(present(st)).toBeTruthy()
      return
    }
  }
  throw new Error(`the QCap ${what} download did not finish`)
}

export default {
  'qcap-design-ready': async (page) => {
    await download(page, 'models')
    const built = await page.request.post('/api/layout/build', { data: { doc: QCAP_DOC }, timeout: 300_000 })
    expect(built.ok(), await built.text()).toBeTruthy()
    const { design } = await built.json()
    for (const margin of [200, 400]) {
      const r = await page.request.post('/api/qcap/estimate', {
        data: { design, instances: ['TP1'], method: 'qcap', margin_um: margin },
        timeout: 300_000,
      })
      expect(r.ok(), await r.text()).toBeTruthy()
    }
    await page.addInitScript(
      ([k, v]) => {
        try {
          if (!localStorage.getItem(k)) localStorage.setItem(k, v)
        } catch {
          // storage blocked: the page just starts empty
        }
      },
      [KEY, JSON.stringify(QCAP_DOC)],
    )
  },
  'qcap-dataset-ready': async (page) => {
    await download(page, 'models')
    await download(page, 'dataset')
    const r = await page.request.post('/api/qcap/dataset/compare', { data: { design_id: DATASET_DESIGN, methods: ['qcap'] }, timeout: 300_000 })
    expect(r.ok(), await r.text()).toBeTruthy()
  },
}
