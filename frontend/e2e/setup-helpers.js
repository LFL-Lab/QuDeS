// Shared helpers for the Simulate-page SETUP specs (ports, junctions, open
// ends, fine mesh, region, saved states, settings, build). Not a spec itself.
//
// These build on helpers.js (loadDesign, worldToScreen, clickWorld,
// openSimTab) and add: a shared-page pattern (load the fixture design once per
// spec file, reset the edits between tests), backend read/reset helpers, and
// the viewer tool buttons.
//
// The design is the 2 mm chip of fixtures/e2e_design.py, in mm with y up:
//   Q1  transmon pocket at the origin; top pad x -0.2275..0.2275, y 0.015..0.105
//       (its top edge y = 0.105 faces the ground plane, which starts at the
//       pocket edge y = 0.325); the pocket is 650 x 650 um.
//   feed  CPW along y = 0 from x = -1 (chip edge) to x = -0.45; trace 10 um,
//       gap 6 um.
import { expect, test } from '@playwright/test'
import { freshDesignCopy, loadDesign, viewer, clickWorld, worldToScreen, openSimTab } from './helpers.js'
import { METAL_NM, SUBSTRATE_UM } from '../src/test-utils/processNumbers.js'

export { freshDesignCopy, loadDesign, viewer, clickWorld, worldToScreen, openSimTab }

// One page for a whole (serial) describe block: loading the design runs a
// Qiskit Metal script, which takes seconds. Returns { page, script, close }.
export async function openSharedPage(browser) {
  test.setTimeout(240_000)
  const baseURL = test.info().project.use.baseURL
  const context = await browser.newContext({ baseURL, viewport: { width: 1700, height: 1200 } })
  const page = await context.newPage()
  const script = freshDesignCopy()
  await loadDesign(page, script)
  return { page, context, script }
}

// The design as the backend holds it (the truth behind the UI).
export async function backendState(page) {
  const res = await page.request.get('/api/design/current')
  expect(res.ok()).toBeTruthy()
  return res.json()
}

// The full-chip design (before any region is applied).
export function fullOf(state) {
  return state.full_design ?? state.design
}

async function post(page, url, body) {
  const res = await page.request.post(url, { data: body })
  expect(res.ok(), `${url}: ${await res.text()}`).toBeTruthy()
  return res
}

// Put the backend back to "no edits" (no ports / junctions / open ends / mesh
// rules / region, and the saved states deleted) and reload the page so the UI
// shows that. Boolean history is left alone (specs here do not use it).
// Simulation settings live in localStorage; pass keepSettings=false to clear
// them too.
export async function resetSetup(page, { keepSettings = false, keepStates = false } = {}) {
  await page.unrouteAll({ behavior: 'ignoreErrors' }) // mocks from the previous test
  await post(page, '/api/design/region', { region: null })
  await post(page, '/api/design/ports', { ports: [] })
  await post(page, '/api/design/open-ends', { ends: [] })
  await post(page, '/api/design/mesh-rules', { rules: [] })
  await post(page, '/api/design/junctions', { wires: [], points: [] })
  if (!keepStates) {
    const states = await (await page.request.get('/api/design/states')).json()
    for (const s of states) await page.request.delete(`/api/design/states/${s.id}`)
  }
  if (!keepSettings) {
    await flushPendingSettings(page) // else the page stores its old settings again over the cleared ones
    await page.evaluate(() => localStorage.clear())
  }
  await page.goto('/simulate')
  await expect(page.locator('.toolbar-status .status-ok')).toContainText('2 components')
  await expect(viewer(page)).toBeVisible()
}

// The Simulate page saves its settings a moment after the last change, and at once when the page is left. Settings
// written to localStorage by a test while a save is pending would be overwritten by it, so make it save first.
export async function flushPendingSettings(page) {
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')))
}

// The process thicknesses a user types on Model & GDS before building (illustrative values: the app has none of its own):
// the substrate's (um) and the e2e design's metal layer's (nm), stored as the script's settings; the page is reloaded.
export { METAL_NM, SUBSTRATE_UM }
export async function storeThickness(page, scriptPath) {
  await flushPendingSettings(page)
  await page.evaluate(([key, sub, metal]) => {
    const cur = JSON.parse(localStorage.getItem(key) || 'null') || { version: 1, settings: {} }
    const model = cur.settings.model || {}
    model.substrate_thickness = sub
    model.layers = [{ key: '1', layer: 1, thickness: metal }]
    cur.settings.model = model
    localStorage.setItem(key, JSON.stringify(cur))
  }, [`ansysSim.simSettings.v1:${scriptPath}`, SUBSTRATE_UM, METAL_NM])
  await page.reload()
  await expect(viewer(page)).toBeVisible()
}

// A viewer tool button (Ports, Junctions, Open end, Cut chip, Measure) or one
// of a tool's sub-tools, by accessible name.
export async function pickTool(page, name) {
  const btn = page.getByRole('toolbar', { name: 'Viewer tools' }).getByRole('button', { name, exact: true })
  if ((await btn.getAttribute('aria-pressed')) !== 'true') await btn.click()
  await expect(btn).toHaveAttribute('aria-pressed', 'true')
}

// The status line at the bottom of the viewer (coordinates + hints).
export function viewerHint(page) {
  return page.locator('.viewer-coords')
}

// Escape goes to the window; make sure no text field owns the focus.
export async function pressEscape(page) {
  await page.evaluate(() => document.activeElement?.blur?.())
  await page.keyboard.press('Escape')
}

// Zoom the viewer in around a design point (wheel = exp(-deltaY * 0.0015)), so
// features a few um wide are several pixels wide and clicks land exactly.
export async function zoomInAt(page, x, y, deltaY = -2000) {
  const before = await viewer(page).getAttribute('viewBox')
  const p = await worldToScreen(page, x, y)
  await page.mouse.move(p.x, p.y)
  await page.mouse.wheel(0, deltaY)
  await expect.poll(() => viewer(page).getAttribute('viewBox')).not.toBe(before)
}

// Back to the whole design in view.
export async function fitView(page) {
  await page.getByRole('button', { name: 'Fit design' }).click()
}

// Answer the next window.confirm / alert: returns an object whose .message is
// filled in when the dialog appears. Register BEFORE the click that opens it.
export function answerDialog(page, accept) {
  const seen = { message: '' }
  page.once('dialog', async (d) => {
    seen.message = d.message()
    if (accept) await d.accept()
    else await d.dismiss()
  })
  return seen
}

// Put a complete setup into the backend through its API (fast; the specs that
// are about the UI draw things by hand instead): a junction (wire + point), a
// fine-mesh rule per Q1 pad, a lumped port, an open end on the CPW end, and a
// simulation region around Q1 and the feed. Then reload the page.
export async function seedSetup(page) {
  const json = async (res) => {
    expect(res.ok(), await res.text()).toBeTruthy()
    return res.json()
  }
  await post(page, '/api/design/junctions', {
    wires: [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0.06], [0, 0.3]] }],
    points: [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.2], length_um: 2 }],
  })
  const st = await backendState(page)
  const q1 = fullOf(st).shapes.filter((s) => s.component === 'Q1' && !s.subtract && s.kind !== 'junction').map((s) => s.id)
  const proposed = await json(await post(page, '/api/design/mesh-rules/propose', { shape_ids: q1 }))
  await post(page, '/api/design/mesh-rules', { rules: proposed.map((r, i) => ({ ...r, id: 'm' + (i + 1), name: 'mesh' + (i + 1) })) })
  const open = await json(await post(page, '/api/design/open-ends/propose', { edge: [[-1, -0.005], [-1, 0.005]], layer: 1 }))
  await post(page, '/api/design/open-ends', { ends: [{ ...open, id: 'o1', name: 'open1' }] })
  await post(page, '/api/design/ports', {
    ports: [{ id: 'p1', name: 'Port1', kind: 'lumped', method: 'line', a: [0, 0.06], b: [0, 0.3], width_um: 10, layer: 1 }],
  })
  await post(page, '/api/design/region', { region: { method: 'objects', components: ['Q1', 'feed'] } })
  await page.reload()
  await expect(page.locator('.toolbar-status .status-ok')).toContainText('components')
}

// The edits the backend holds (what a saved state must restore exactly).
export async function setupSnapshot(page) {
  const st = await backendState(page)
  const d = fullOf(st)
  return {
    region: st.region,
    ports: d.ports ?? [],
    jj_wires: d.jj_wires ?? [],
    jj_points: d.jj_points ?? [],
    open_ends: d.open_ends ?? [],
    mesh_rules: d.mesh_rules ?? [],
  }
}
