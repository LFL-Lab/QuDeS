// Shared helpers for the e2e specs (not a spec itself: no .spec.js suffix).
//
// !! These specs drive a REAL backend: loading a design replaces the design
// !! the backend has loaded (one design per backend process), and ports /
// !! junctions / mesh rules are saved into its design cache. Run them only
// !! against a SEPARATE dev instance (its own FastAPI + Vite, e.g. with
// !! ANSYS_SIM_STATE_DIR pointing at a scratch folder), never against the
// !! app you are working in. Nothing here builds or solves in AEDT.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const FIXTURES = path.join(HERE, 'fixtures')
export const DESIGN_SCRIPT = path.join(FIXTURES, 'e2e_design.py')

// A fresh copy of the fixture design in its own temp folder: no saved edits,
// states or settings from an earlier run (those are keyed on the script path).
export function freshDesignCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-e2e-'))
  const dest = path.join(dir, 'e2e_design.py')
  fs.copyFileSync(DESIGN_SCRIPT, dest)
  return dest
}

// "Import Python file" opens a native file dialog on the backend machine;
// answer it in the browser instead (the load itself is real).
export async function loadDesign(page, scriptPath) {
  await page.route('**/api/design/pick-file', (route) => route.fulfill({ json: { path: scriptPath } }))
  await page.goto('/simulate')
  await expect(page.getByRole('heading', { name: 'Simulate', level: 1 })).toBeVisible()
  await page.getByRole('button', { name: 'Import Python file' }).first().click()
  // Running the Qiskit Metal script takes a few seconds (first time: longer).
  await expect(page.locator('.toolbar-status .status-ok')).toContainText('2 components', { timeout: 180_000 })
  await expect(page.locator('.script-path')).toContainText('e2e_design.py')
  await expect(viewer(page)).toBeVisible()
}

export function viewer(page) {
  return page.getByRole('img', { name: 'Design layout' })
}

// Design coordinates (mm, y up) -> page pixels, from the viewer's <svg>
// viewBox (world units, y flipped; preserveAspectRatio="none").
export async function worldToScreen(page, x, y) {
  const { vb, box } = await viewer(page).evaluate((el) => ({
    vb: el.getAttribute('viewBox').trim().split(/[\s,]+/).map(Number),
    box: el.getBoundingClientRect().toJSON(),
  }))
  return {
    x: box.x + ((x - vb[0]) / vb[2]) * box.width,
    y: box.y + ((-y - vb[1]) / vb[3]) * box.height,
  }
}

export async function clickWorld(page, x, y) {
  const p = await worldToScreen(page, x, y)
  await page.mouse.move(p.x, p.y) // the viewer tracks the cursor (hover / snap) on move
  await page.mouse.click(p.x, p.y)
}

// A settings tab; clicking the tab that is already open collapses the panel,
// so only click when it is not selected yet.
// A simulation (Q3D, HFSS Driven Modal, ...) has no tab of its own: it is
// picked in the "Simulation to build" dropdown (which also makes it the one
// built) and its settings are the "<label> settings" tab (openSimulation).
export const SHARED_SIM_TABS = ['Model & GDS', 'Build & results']
export async function openSimTab(page, label) {
  if (!SHARED_SIM_TABS.includes(label)) return openSimulation(page, label)
  // a tab with problems carries their count in its name, as in "Model & GDS 2 problems"
  const tab = page.getByRole('tab', { name: new RegExp(`^${label}( \\d+ problems?)?$`) })
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  return page.getByRole('tabpanel', { name: label })
}

// The "Simulation to build" dropdown.
export function simPicker(page) {
  return page.getByRole('combobox', { name: 'Simulation to build' })
}

// The option value of a simulation in the dropdown, by its label (an option
// reads "<label>" or "<label> (n problems)").
export async function simOptionValue(page, label) {
  const pick = simPicker(page)
  await expect(pick).toBeVisible()
  const value = await pick.evaluate(
    (el, l) => [...el.options].find((o) => o.textContent === l || o.textContent.startsWith(`${l} (`))?.value ?? null,
    label,
  )
  expect(value, `no simulation "${label}" in the dropdown`).not.toBeNull()
  return value
}

// Pick a simulation in the dropdown (it becomes the one built) and open its
// settings tab; returns its tab panel.
export async function openSimulation(page, label) {
  const pick = simPicker(page)
  const value = await simOptionValue(page, label)
  if ((await pick.inputValue()) !== value) await pick.selectOption(value)
  await expect(pick).toHaveValue(value)
  const tab = page.getByRole('tab', { name: `${label} settings`, exact: true })
  if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  return page.getByRole('tabpanel', { name: label, exact: true })
}
