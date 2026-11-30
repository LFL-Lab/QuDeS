// Start-state presets for the GDS 4 Fab tutorials (src/tutorials/content/gds4fab.js).
//
// The page edits a layout that lives on the backend (KLayout's database), so a preset can build a real GDS file with the
// backend's own API (new layout -> edits -> save) and then answer the two native file dialogs (pick-open / pick-save) in the
// browser, as the e2e specs do. Nothing here is mocked except those dialogs. The DRC rules are the open QPDK rules that ship
// with the app: a metal minimum width of 2 um on layer 1/0 (MET.W.1), so a shape on 1/0 narrower than that is a violation.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect } from '@playwright/test'

async function api(page, url, data) {
  const res = await page.request.post(url, { data, timeout: 60_000 })
  expect(res.ok(), `${url}: ${await res.text()}`).toBeTruthy()
  return res.json()
}

// The save dialog answers with a new file in a private folder.
async function answerSave(page, env) {
  env.gdsDir = env.gdsDir || fs.mkdtempSync(path.join(os.tmpdir(), 'gds4fab-'))
  env.gdsSaveAs = path.join(env.gdsDir, 'chip_fab.gds')
  await page.route('**/api/gdsfab/pick-save', (r) => r.fulfill({ json: { path: env.gdsSaveAs } }))
}

// Builds chip.gds: layers 1/0 "Metal" and 2/0 "Via"; TOP has a metal box (-50,-30)-(50,30) and a via box (20,-10)-(45,20)
// that overlaps it; with `withCells` a cell PAD (a 5 um metal box) is placed twice in TOP; with `thinLine` a metal strip
// 1 um wide and 60 um tall, 10 um to the right of the metal box, which breaks QPDK's 2 um minimum width (MET.W.1).
async function chipFile(page, env, withCells, thinLine = false) {
  await answerSave(page, env)
  const doc = await api(page, '/api/gdsfab/new', { name: 'TOP' })
  const op = (name, args) => api(page, `/api/gdsfab/${doc.id}/op`, { op: name, args })
  await op('layer_add', { layer: 1, datatype: 0, name: 'Metal' })
  await op('layer_add', { layer: 2, datatype: 0, name: 'Via' })
  await op('draw', { cell_name: 'TOP', layer_key: '1/0', kind: 'box', pts: [[-50, -30], [50, 30]] })
  await op('draw', { cell_name: 'TOP', layer_key: '2/0', kind: 'box', pts: [[20, -10], [45, 20]] })
  if (thinLine) await op('draw', { cell_name: 'TOP', layer_key: '1/0', kind: 'box', pts: [[60, -30], [61, 30]] })
  if (withCells) {
    await op('cell_add', { name: 'PAD' })
    await op('draw', { cell_name: 'PAD', layer_key: '1/0', kind: 'box', pts: [[0, 0], [5, 5]] })
    await op('instance_add', { cell_name: 'TOP', child: 'PAD', x: -40, y: 35 })
    await op('instance_add', { cell_name: 'TOP', child: 'PAD', x: 30, y: 35 })
  }
  const file = path.join(env.gdsDir, 'chip.gds')
  await api(page, `/api/gdsfab/${doc.id}/save`, { path: file })
  const closed = await page.request.delete(`/api/gdsfab/${doc.id}`)
  expect(closed.ok()).toBeTruthy()
  env.gdsFile = file
  // The page asks the native file dialog for a path; it gets the file above.
  await page.route('**/api/gdsfab/pick-open', (r) => r.fulfill({ json: { path: file } }))
}

export default {
  // Only the Save as dialog is answered (a fresh layout is made on the page itself).
  'gds4fab-dialogs': answerSave,
  // chip.gds: Metal 1/0 + Via 2/0 boxes, no sub-cells.
  'gds4fab-file': (page, env) => chipFile(page, env, false),
  // The same with a cell PAD placed twice in TOP (the cell tree shows PAD x2).
  'gds4fab-file-cells': (page, env) => chipFile(page, env, true),
  // The same as chip.gds with a thin metal strip next to the metal box: the one QPDK violation (MET.W.1) of the DRC tutorials.
  'gds4fab-file-thin-line': (page, env) => chipFile(page, env, false, true),
}
