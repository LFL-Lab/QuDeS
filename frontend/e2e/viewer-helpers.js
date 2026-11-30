// Helpers shared by the simulate-*.spec.js files (viewer + geometry editing).
//
// !! Same warning as helpers.js: these specs replace the design the backend
// !! has loaded - run them only against the isolated instance
// !! (`npm run test:e2e:isolated`), never against the app you are using.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect } from '@playwright/test'
import { FIXTURES, freshDesignCopy, loadDesign, viewer, worldToScreen, clickWorld } from './helpers.js'

export { FIXTURES, freshDesignCopy, loadDesign, viewer, worldToScreen, clickWorld }
export const LAYERS_SCRIPT = path.join(FIXTURES, 'e2e_layers.py')
export const BROKEN_SCRIPT = path.join(FIXTURES, 'e2e_broken.py')
export const LATE_ERROR_SCRIPT = path.join(FIXTURES, 'e2e_late_error.py')

export const status = (page) => page.locator('.toolbar-status .status-ok')
export const tools = (page) => page.getByRole('toolbar', { name: 'Viewer tools' })
export const coords = (page) => page.locator('.viewer-coords')
export const tooltip = (page) => page.locator('.viewer-tooltip')
export const componentItem = (page, name) => page.locator(`.component-item[data-name="${name}"]`)
export const inspector = (page) => page.locator('.inspector')
export const shapesPanel = (page) => page.locator('section.shape-selection')
export const selectedCount = (page) => shapesPanel(page).getByRole('heading', { name: /^Selected shapes/ }).locator('.muted')
export const undoBtn = (page) => page.getByRole('button', { name: 'Undo', exact: true })
export const redoBtn = (page) => page.getByRole('button', { name: 'Redo', exact: true })
export const btn = (page, name) => page.getByRole('button', { name })
export const shapeEl = (page, id) => page.locator(`svg.design-svg [data-shape="${id}"]`).first()
export const selectedOverlay = (page) => page.locator('svg.design-svg .overlay-selected [data-shape]')

export async function viewBox(page) {
  return (await viewer(page).getAttribute('viewBox')).trim().split(/[\s,]+/).map(Number)
}

// A page in its own browser context (own localStorage), for describe.serial
// blocks that share one loaded design. Accepts confirm() dialogs by default.
export async function newViewerPage(browser, { acceptDialogs = true } = {}) {
  const baseURL = test_baseURL()
  const context = await browser.newContext({ baseURL, viewport: { width: 1600, height: 1100 } })
  const page = await context.newPage()
  page.dialogs = []
  page.on('dialog', (d) => {
    page.dialogs.push(d.message())
    return acceptDialogs ? d.accept() : d.dismiss()
  })
  return page
}
function test_baseURL() {
  const port = Number(process.env.E2E_WEB_PORT || (process.env.E2E_ISOLATED ? 5274 : 5174))
  return `http://localhost:${port}`
}

// The design the backend holds now (same JSON the page shows).
export async function currentDesign(page) {
  const res = await page.request.get('/api/design/current')
  expect(res.ok()).toBeTruthy()
  return res.json()
}

// Unload whatever the backend has loaded (the app's own Close endpoint).
export async function clearBackend(page) {
  const res = await page.request.post('/api/design/clear')
  expect(res.ok()).toBeTruthy()
}

// The native file dialog is answered in the browser: "Import" picks `scriptPath`.
export async function answerPicker(page, scriptPath) {
  await page.unroute('**/api/design/pick-file')
  await page.route('**/api/design/pick-file', (route) => route.fulfill({ json: { path: scriptPath } }))
}

export async function importAndWait(page, scriptPath, components) {
  await answerPicker(page, scriptPath)
  await page.getByRole('button', { name: 'Import Python file' }).first().click()
  await expect(status(page)).toContainText(`${components} components`, { timeout: 180_000 })
  await expect(page.locator('.script-path')).toContainText(path.basename(scriptPath))
  await expect(viewer(page)).toBeVisible()
}

// A copy of a fixture script in its own temp folder (no saved edits / states).
export function copyFixture(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-e2e-'))
  const dest = path.join(dir, path.basename(script))
  fs.copyFileSync(script, dest)
  return dest
}

// Page-pixel center of a rendered shape's bounding box (fine for the
// rectangular pads/bars of the fixtures).
export async function shapeCenter(page, id) {
  const box = await shapeEl(page, id).boundingBox()
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

// Click a shape by id, optionally with a modifier key held (Control / Shift).
export async function clickShape(page, id, modifier) {
  const p = await shapeCenter(page, id)
  await page.mouse.move(p.x, p.y)
  if (modifier) await page.keyboard.down(modifier)
  await page.mouse.click(p.x, p.y)
  if (modifier) await page.keyboard.up(modifier)
}

// Zoom the viewer so the whole design is visible again and back in Object mode
// with nothing selected (a cheap between-tests reset that keeps the design).
export async function resetViewer(page) {
  await page.getByRole('button', { name: 'Fit design' }).click()
  await page.keyboard.press('1')
  await page.keyboard.press('Escape')
}

// Send a shortcut key to the window (viewer shortcuts are window listeners).
export async function key(page, k) {
  await page.evaluate(() => document.activeElement?.blur?.())
  await page.keyboard.press(k)
}

// {"Q1.pad_top": 2, ...}: the backend's shape ids by "component.element" (the
// ids are what the boolean endpoint and data-shape attributes use).
export async function shapeIds(page) {
  const j = await currentDesign(page)
  const d = j.full_design ?? j.design
  return Object.fromEntries(d.shapes.map((s) => [`${s.component}.${s.element}`, s.id]))
}
