// Simulate page: the cross-section line of Q2D (Ansys) and Mode analysis (Palace).
//
// HOW IT WORKS
//  * Both simulations solve the 2D cross-section along one line through the design. The line is stored with the
//    Model & GDS settings (mm, design coordinates) and edited in the "Cross-section" section of the Q2D and the
//    Palace "Mode analysis" tab: two points A and B typed in, or drawn in the viewer with the "Draw in the viewer"
//    button (two clicks; Esc cancels). It is drawn in the viewer, dashed, from A to B.
//  * Build (and the Palace bundle) are blocked until the line is set: "Draw the cross-section line first".
//  * Building the design in AEDT / running Palace is covered by the backend tests (fake AEDT, real gmsh).
//
// !! Run only against the isolated instance (see helpers.js).
import { expect, test } from '@playwright/test'
import { clickWorld, openSharedPage, openSimTab, pressEscape, resetSetup, storeThickness, viewerHint } from './setup-helpers.js'

test.describe.serial('cross-section line (Q2D, Palace mode analysis)', () => {
  test.describe.configure({ timeout: 90_000 })
  test.use({ actionTimeout: 15_000 })
  let ctx
  let page
  test.beforeAll(async ({ browser }) => {
    ctx = await openSharedPage(browser)
    page = ctx.page
  })
  test.afterAll(async () => {
    await ctx?.context.close()
  })
  test.beforeEach(async () => {
    await resetSetup(page)
    await storeThickness(page, ctx.script) // the substrate and metal thicknesses are the user's: typed before building
  })

  const line = () => page.getByTestId('xsec-line')
  const summary = () => page.getByTestId('xsection-summary')
  const buildQ2d = () => page.getByRole('button', { name: /^Build Q2D$/ })

  test('Q2D: Build is blocked until the line is drawn in the viewer, then the line shows and survives a reload', async () => {
    const q2d = await openSimTab(page, 'Q2D')
    await expect(buildQ2d()).toBeDisabled()
    await expect(buildQ2d()).toHaveAttribute('title', /Draw the cross-section line first/)
    await expect(summary()).toContainText('No line yet')
    await expect(line()).toHaveCount(0)

    await q2d.getByRole('button', { name: 'Draw in the viewer' }).click()
    await expect(viewerHint(page)).toContainText('cross-section line')
    await clickWorld(page, -0.2, 0.1)
    await expect(viewerHint(page)).toContainText('click the other end of the cross-section line')
    await clickWorld(page, 0.2, 0.1)

    await expect(line()).toHaveCount(1)
    await expect(summary()).toContainText('Length')
    await expect(q2d.getByLabel('Cross-section A x')).not.toHaveValue('')
    await expect(buildQ2d()).toBeEnabled()

    await page.reload()
    await expect(line()).toHaveCount(1) // the line is part of the saved settings
  })

  test('typing the end points draws the line; Reverse swaps the ends; Clear removes it', async () => {
    const q2d = await openSimTab(page, 'Q2D')
    for (const [name, v] of [['A x', '-0.1'], ['A y', '0'], ['B x', '0.1'], ['B y', '0']]) {
      await q2d.getByLabel(`Cross-section ${name}`).fill(v)
    }
    await expect(line()).toHaveCount(1)
    await expect(summary()).toContainText('Length 200 µm')
    await q2d.getByRole('button', { name: 'Reverse' }).click()
    await expect(q2d.getByLabel('Cross-section A x')).toHaveValue('0.1')
    await q2d.getByRole('button', { name: 'Clear' }).click()
    await expect(line()).toHaveCount(0)
    await expect(q2d.getByLabel('Cross-section A x')).toHaveValue('')
  })

  test('Esc cancels drawing the line', async () => {
    const q2d = await openSimTab(page, 'Q2D')
    await q2d.getByRole('button', { name: 'Draw in the viewer' }).click()
    await clickWorld(page, 0, 0)
    await pressEscape(page) // the half-drawn line first ...
    await expect(q2d.getByRole('button', { name: 'Cancel drawing' })).toBeVisible()
    await pressEscape(page) // ... then the tool
    await expect(q2d.getByRole('button', { name: /Draw in the viewer/ })).toBeVisible()
    await expect(line()).toHaveCount(0)
  })

  test('Q2D has its own options: design, adaptive setup, solver and results', async () => {
    const q2d = await openSimTab(page, 'Q2D')
    for (const title of ['Design', 'Cross-section', 'Adaptive setup', 'Solver', 'Results']) {
      await expect(q2d.getByRole('group', { name: title, exact: true })).toBeVisible()
    }
    await expect(q2d.getByLabel('Design name')).toHaveValue('Q2D')
    await q2d.getByLabel('Thickness of 2D sheet layers').fill('0')
    await expect(q2d.getByText('Min 0.001')).toBeVisible()
  })

  test('Palace mode analysis: same line, its own options, and Build is blocked without it', async () => {
    await page.getByRole('button', { name: 'Palace' }).click()
    const mode = await openSimTab(page, 'Mode analysis')
    await expect(mode.getByTestId('xsection-editor')).toBeVisible()
    for (const title of ['Cross-section', 'Mode problem', 'Domain', 'Mesh (Gmsh)', 'Solver (Palace)']) {
      await expect(mode.getByRole('group', { name: title, exact: true })).toBeVisible()
    }
    await expect(mode.getByLabel('Frequency')).toHaveValue('5')
    await expect(mode.getByLabel('Target effective index')).toHaveValue('')
    await expect(page.locator('button[title*="Draw the cross-section line first"]').first()).toBeDisabled()
    for (const [name, v] of [['A x', '-0.1'], ['A y', '0'], ['B x', '0.1'], ['B y', '0']]) {
      await mode.getByLabel(`Cross-section ${name}`).fill(v)
    }
    await expect(line()).toHaveCount(1)
    await mode.getByLabel('Number of modes').fill('0')
    await expect(mode.getByText('Min 1')).toBeVisible()
  })
})
