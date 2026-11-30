// Simulate page: loading, reloading, closing and clearing a design.
//
// How it works (UI):
//  - The Simulate page (/simulate) starts blank ("No design loaded") when the
//    backend holds nothing. "Import Python file" opens a NATIVE file dialog on
//    the machine running the backend (POST /api/design/pick-file); these specs
//    answer it in the browser with page.route, everything after that is real:
//    the backend runs the Qiskit Metal script headless (a few seconds) and
//    returns the geometry, which the page draws.
//  - Once loaded, the toolbar shows the script name and a green status
//    "<n> components · loaded in <t> s". The side panel lists the components.
//  - Reload re-runs the same script. Close unloads the design from the app
//    (files on disk are never touched). "Clear saved data" forgets everything
//    the app saved for that script (edits, settings) and loads it fresh.
//  - Undo / Redo (toolbar) are only enabled after a boolean edit.
//  - Errors: a script that fails to run shows a red "Could not load <file>"
//    box with the error and traceback and the previously loaded design (if
//    any) stays visible; a request-level error (missing file) shows a
//    dismissable red banner with the backend message; a script that builds
//    the design and raises afterwards shows an amber warning but keeps it.
//  - A fresh browser page load picks up the design the backend already holds
//    (GET /api/design/current) - the design is not stored in the browser.
//
// !! Run only against the isolated instance (see helpers.js).
import { expect, test } from '@playwright/test'
import {
  BROKEN_SCRIPT, LATE_ERROR_SCRIPT, LAYERS_SCRIPT, answerPicker, btn, clearBackend, componentItem, copyFixture,
  freshDesignCopy, importAndWait, newViewerPage, redoBtn, status, undoBtn, viewer,
} from './viewer-helpers.js'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let page
let script

test.beforeAll(async ({ browser }) => {
  page = await newViewerPage(browser)
  script = freshDesignCopy()
  await page.goto('/simulate')
  await clearBackend(page)
  await page.reload()
})
test.afterAll(async () => {
  await page.context().close().catch(() => {}) // (shared test-results dir may be cleaned by another run)
})

test('with nothing loaded the page is blank: an Import prompt, and Reload / Close / Clear / Undo / Redo are disabled', async () => {
  await expect(page.getByRole('heading', { name: 'No design loaded' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Import Python file' })).toHaveCount(2) // toolbar + empty-state
  await expect(btn(page, /Reload/)).toBeDisabled()
  await expect(btn(page, /Close/)).toBeDisabled()
  await expect(btn(page, /Clear saved data/)).toBeDisabled()
  await expect(undoBtn(page)).toBeDisabled()
  await expect(redoBtn(page)).toBeDisabled()
  await expect(viewer(page)).toHaveCount(0)
})

test('importing a script runs it, shows the component count and script name, and draws the design', async () => {
  await importAndWait(page, script, 2)
  await expect(status(page)).toHaveText(/^2 components · loaded in \d+\.\d s$/)
  await expect(page.locator('.script-path')).toHaveText('e2e_design.py')
  await expect(page.locator('.script-path')).toHaveAttribute('title', script)
  await expect(page.getByRole('heading', { name: /^Components/ })).toContainText('(2)')
  await expect(componentItem(page, 'Q1')).toContainText('TransmonPocket')
  await expect(componentItem(page, 'feed')).toContainText('Feedline')
  // Metal is drawn (Q1 has pads, the feed a trace) and nothing is selected yet.
  await expect(page.locator('svg.design-svg .layer-metal [data-shape]')).not.toHaveCount(0)
  await expect(page.locator('.inspector')).toHaveCount(0)
  // A fresh design has nothing to undo; the toolbar buttons are now usable.
  await expect(undoBtn(page)).toBeDisabled()
  await expect(btn(page, /Reload/)).toBeEnabled()
  await expect(btn(page, /Close/)).toBeEnabled()
  await expect(btn(page, /Clear saved data/)).toBeEnabled()
})

test('canceling the file dialog (no path picked) leaves the loaded design alone', async () => {
  await page.unroute('**/api/design/pick-file')
  await page.route('**/api/design/pick-file', (route) => route.fulfill({ json: { path: null } }))
  await page.getByRole('button', { name: 'Import Python file' }).first().click()
  await expect(btn(page, /Import Python file/).first()).toBeEnabled()
  await expect(status(page)).toContainText('2 components')
  await expect(page.locator('.banner-error, .load-failure')).toHaveCount(0)
})

test('Reload re-runs the same script and shows a busy indicator meanwhile', async () => {
  await componentItem(page, 'Q1').click()
  await expect(page.locator('.inspector')).toBeVisible()
  await btn(page, /Reload/).click()
  await expect(page.getByText(/Running script… \d+ s/)).toBeVisible() // busy indicator
  await expect(btn(page, /Reload/)).toBeDisabled() // no second run while busy
  await expect(status(page)).toContainText('2 components', { timeout: 120_000 })
  await expect(page.locator('.script-path')).toHaveText('e2e_design.py')
})

test('importing another script replaces the design', async () => {
  await importAndWait(page, copyFixture(LAYERS_SCRIPT), 4)
  await expect(page.locator('.script-path')).toHaveText('e2e_layers.py')
  await expect(page.getByRole('heading', { name: /^Components/ })).toContainText('(4)')
  for (const n of ['Q1', 'Q2', 'strap', 'wire2']) await expect(componentItem(page, n)).toBeVisible()
  await expect(componentItem(page, 'feed')).toHaveCount(0)
})

test('a fresh page load shows the design the backend already holds (nothing is stored in the browser)', async () => {
  await page.reload()
  await expect(page.locator('.script-path')).toHaveText('e2e_layers.py')
  await expect(status(page)).toContainText('4 components')
  await expect(viewer(page)).toBeVisible()
})

test('a script with a syntax error shows "Could not load" with the error and traceback, keeps the old design, and is dismissable', async () => {
  await answerPicker(page, BROKEN_SCRIPT)
  await page.getByRole('button', { name: 'Import Python file' }).first().click()
  const box = page.locator('.load-failure')
  await expect(box).toBeVisible({ timeout: 120_000 })
  await expect(box).toContainText('Could not load e2e_broken.py')
  await expect(box.locator('p').first()).toContainText(/SyntaxError|was never closed|invalid syntax/i)
  await expect(box.locator('pre.code-block').first()).toContainText('e2e_broken.py')
  await expect(box).toContainText('Still showing the previously loaded design.')
  // The previous design is still there and usable.
  await expect(componentItem(page, 'Q2')).toBeVisible()
  await expect(viewer(page)).toBeVisible()
  await box.getByRole('button', { name: 'Dismiss' }).click()
  await expect(box).toHaveCount(0)
})

test('a failed load leaves Reload pointing at the failed script (it re-runs and fails again)', async () => {
  await answerPicker(page, BROKEN_SCRIPT)
  await page.getByRole('button', { name: 'Import Python file' }).first().click()
  await expect(page.locator('.load-failure')).toBeVisible({ timeout: 120_000 })
  await expect(page.locator('.script-path')).toHaveText('e2e_broken.py')
  await btn(page, /Reload/).click()
  await expect(page.locator('.load-failure')).toBeVisible({ timeout: 120_000 })
  await expect(page.locator('.load-failure')).toContainText('Could not load e2e_broken.py')
  // A good script afterwards clears the failure box.
  await importAndWait(page, script, 2)
  await expect(page.locator('.load-failure')).toHaveCount(0)
})

test('a script path that does not exist shows the backend message in a dismissable banner', async () => {
  await answerPicker(page, 'C:\\definitely\\not\\here\\missing_design.py')
  await page.getByRole('button', { name: 'Import Python file' }).first().click()
  const banner = page.locator('.banner-error')
  await expect(banner).toContainText('File not found')
  await expect(banner).toContainText('missing_design.py')
  await expect(status(page)).toContainText('2 components') // still the previous design
  await banner.getByRole('button', { name: 'Dismiss' }).click()
  await expect(banner).toHaveCount(0)
})

test('a script that builds the design and then raises keeps the design and shows a warning', async () => {
  await importAndWait(page, copyFixture(LATE_ERROR_SCRIPT), 1)
  const warn = page.locator('.banner-warn')
  await expect(warn).toContainText('The design was built, but the script raised an error afterwards')
  await expect(warn).toContainText('late boom')
  await expect(componentItem(page, 'Q1')).toBeVisible()
  await expect(page.locator('.load-failure')).toHaveCount(0)
})

test('Close unloads the design without asking when there are no edits, back to the blank page', async () => {
  await importAndWait(page, script, 2)
  page.dialogs.length = 0
  await btn(page, /Close/).click()
  await expect(page.getByRole('heading', { name: 'No design loaded' })).toBeVisible()
  expect(page.dialogs).toEqual([])
  await expect(page.locator('.script-path')).toHaveCount(0)
  await expect(status(page)).toHaveCount(0)
  // The backend forgot it too: a page reload stays blank.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'No design loaded' })).toBeVisible()
})

test('the empty-state Import button loads a design too', async () => {
  await answerPicker(page, script)
  await page.locator('.design-empty').getByRole('button', { name: 'Import Python file' }).click()
  await expect(status(page)).toContainText('2 components', { timeout: 180_000 })
})

test('Clear saved data asks first: Cancel does nothing, OK reloads the script fresh', async () => {
  page.removeAllListeners('dialog')
  const seen = []
  page.on('dialog', (d) => {
    seen.push(d.message())
    return d.dismiss()
  })
  await btn(page, /Clear saved data/).click()
  await expect.poll(() => seen.length).toBe(1)
  expect(seen[0]).toContain('Clear everything saved for e2e_design.py')
  expect(seen[0]).toContain('the simulation settings for this script (all tabs)')
  await expect(status(page)).toContainText('2 components')

  page.removeAllListeners('dialog')
  page.on('dialog', (d) => d.accept())
  await btn(page, /Clear saved data/).click()
  await expect(page.getByText(/Running script… \d+ s/)).toBeVisible()
  await expect(status(page)).toContainText('2 components', { timeout: 180_000 })
  await expect(page.locator('.script-path')).toHaveText('e2e_design.py')
})
