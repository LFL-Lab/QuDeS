// Design tab (/design) - runs against the REAL backend (api/layout.py, services/layout/), with Qiskit Metal as
// the tool because it needs nothing but the app's own environment (gdswell / gdsfactory are covered by the
// backend integration tests). Nothing is saved, so no files are written and Simulate is not touched.
//
// What the feature is
//   Place components from the tool's library, join their pins, and watch the layout the tool builds. A snap
//   connection moves the second component so its pin meets the first's (Metal has no such call: the backend
//   solves position and orientation), so that component's own x / y become read-only.
//
// How the UI works
//   - Tool picker (radio group), library with search, and side tabs next to the canvas: "Components" (the list and a
//     properties panel for the selected component) and "Connections" (a form with from / to component, pin, kind).
//   - The document is built shortly after it stops changing; the status line under the canvas reports it.
import { expect, test } from '@playwright/test'

test.describe('Design tab', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.removeItem('qudes.layout.doc.v1'))
  })

  test('places two launchpads with Qiskit Metal and snaps one onto the other', async ({ page }) => {
    await page.goto('/design')
    await page.getByRole('radio', { name: 'Qiskit Metal' }).click()
    await page.getByRole('searchbox', { name: 'Search components' }).fill('LaunchpadWirebond')
    const add = page.getByRole('button', { name: /^\s*LaunchpadWirebond$/ })
    await add.click()
    await add.click()
    await expect(page.getByRole('region', { name: 'Properties of LW2' })).toBeVisible()

    // first build boots the Metal engine process, which takes a few seconds
    await expect(page.getByText('2 components,')).toBeVisible({ timeout: 90_000 })
    await expect(page.getByRole('button', { name: 'Pin LW1.tie' })).toBeVisible()

    await page.getByRole('tab', { name: /^Connections/ }).click() // the form for a new connection is in this side tab
    await page.getByLabel('From component').selectOption('LW1')
    await page.getByLabel('From pin').selectOption('tie')
    await page.getByLabel('To component').selectOption('LW2')
    await page.getByLabel('To pin').selectOption('tie')
    await page.getByLabel('New connection kind').selectOption('snap') // a new connection is a route by default
    await page.getByRole('button', { name: 'Connect', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Remove connection c1' })).toBeVisible()

    // LW2 is now positioned by the connection: its pin sits on LW1's, so it reads as connected
    await expect(page.getByRole('button', { name: 'Pin LW2.tie' })).toHaveClass(/connected/)
    await page.getByRole('tab', { name: /^Components/ }).click()
    await page.getByRole('button', { name: /^LW2/ }).click()
    await expect(page.getByText(/Positioned by c1/)).toBeVisible({ timeout: 30_000 })
    await expect(page.getByRole('region', { name: 'Properties of LW2' }).getByLabel('x (mm)')).toHaveCount(0)
  })

  test('DRC: Run DRC checks the built layout against the backend rules and lists the violations', async ({ page }) => {
    test.setTimeout(120_000)
    // A design's foundry picks its rules (none by default): QPDK, whose open rules ship with the app. The launchpad is
    // drawn with a 1 um lead (trace width and gap), under QPDK's 2 um minimum for metal width and for the slot between metal.
    await page.goto('/design')
    await page.getByRole('radio', { name: 'Qiskit Metal' }).click()
    await page.getByRole('searchbox', { name: 'Search components' }).fill('LaunchpadWirebond')
    await page.getByRole('button', { name: /^\s*LaunchpadWirebond$/ }).click()
    await expect(page.getByText('1 components,')).toBeVisible({ timeout: 90_000 })
    await page.getByRole('button', { name: /^LW1/ }).click()
    await page.locator('.layout-inspector details.lp-params > summary').click()
    const rebuilt = page.waitForResponse((r) => r.url().includes('/layout/build'), { timeout: 90_000 })
    await page.locator('.layout-inspector [data-tour="param-trace_width"] input').fill('1')
    await page.locator('.layout-inspector [data-tour="param-trace_gap"] input').fill('1')
    await rebuilt // the document is built shortly after it stops changing: both edits are in this build
    await expect(page.getByText('1 components,')).toBeVisible({ timeout: 90_000 })
    const foundry = page.getByRole('combobox', { name: 'Foundry' })
    await expect(foundry.locator('option[value="qpdk"]')).toBeAttached()
    await foundry.selectOption('qpdk')
    await expect(page.getByTestId('drc-summary')).toHaveCount(0)
    await page.getByRole('button', { name: 'Run DRC' }).click()
    await expect(page.getByTestId('drc-summary')).toContainText(/\d+ errors?/, { timeout: 30_000 })
    await expect(page.getByTestId('drc-violations')).toContainText('MET.W.1')
    await expect(page.getByTestId('drc-marker').first()).toBeAttached()
    await page.getByTestId('drc-violations').getByRole('button').first().click()
    await expect(page.locator('.lc-drc.focus')).toHaveCount(1)
  })

  test('an unavailable tool says why and offers no library', async ({ page }) => {
    await page.goto('/design')
    const tool = page.getByRole('radio', { name: /DeviceLayout/ })
    await expect(tool).toBeVisible()
    // available or not depends on the machine; if it is not, the banner explains it
    if ((await tool.getAttribute('title'))?.includes('not available')) {
      await tool.click()
      await expect(page.getByRole('alert').first()).toContainText('DeviceLayout.jl is not available')
    }
  })

  test('the design survives leaving the page', async ({ page }) => {
    await page.goto('/design')
    await page.getByRole('radio', { name: 'Qiskit Metal' }).click()
    await page.getByRole('searchbox', { name: 'Search components' }).fill('OpenToGround')
    await page.getByRole('button', { name: /^\s*OpenToGround$/ }).click()
    await expect(page.getByRole('button', { name: /^OTG1/ })).toBeVisible()
    await page.getByRole('link', { name: 'Home' }).click()
    await page.getByRole('link', { name: 'Design' }).first().click()
    await expect(page.getByRole('button', { name: /^OTG1/ })).toBeVisible()
  })
})
