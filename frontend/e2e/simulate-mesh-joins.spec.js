// Fine mesh: the band stops where the metal joins another component, and each join has its own extension.
//
// Fixture: e2e_joined.py - three 10 um traces end to end along y = 0 (B -0.3..-0.1 mm, A -0.1..+0.1 mm,
// C +0.1..+0.3 mm), each in its own 5 um gap cutout. A rule on A has two joins: with B (left, x = -0.1 mm) and with
// C (right, x = +0.1 mm).
//
// Rules
//   - Joins belong to the surrounding band, so the rule's band is switched on first (a new rule has none).
//   - The rule lists its joins (left to right here), each with an extension in um, 0 by default: the band then stops
//     at the join.
//   - A join's extension carries the band that far past it along the neighbor; the other join is not affected.
//   - Hovering a join row marks the join in the viewer.
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { FIXTURES, viewer } from './helpers.js'
import { backendState } from './setup-helpers.js'

test.describe.configure({ mode: 'serial' })

test.describe('fine mesh: joins of the band', () => {
  let page
  let context

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000)
    context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: { width: 1700, height: 1200 } })
    page = await context.newPage()
    const script = path.join(FIXTURES, 'e2e_joined.py')
    await page.route('**/api/design/pick-file', (route) => route.fulfill({ json: { path: script } }))
    await page.goto('/simulate')
    await page.getByRole('button', { name: 'Import Python file' }).first().click()
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('3 components', { timeout: 180_000 })
    await expect(viewer(page)).toBeVisible()
  })
  test.afterAll(async () => {
    await context?.close()
  })
  test.beforeEach(async () => {
    // resetSetup() expects the two-component fixture; this design has three
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await page.request.post('/api/design/mesh-rules', { data: { rules: [] } })
    await page.goto('/simulate')
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('3 components')
    await expect(viewer(page)).toBeVisible()
  })

  const section = () => page.getByRole('group', { name: /^Fine mesh/ })
  const rules = async () => (await backendState(page)).design.mesh_rules ?? []
  const xRange = (rule) => {
    const xs = rule.band_preview.flatMap((poly) => poly.flatMap((ring) => ring.map((pt) => pt[0])))
    return [Math.min(...xs), Math.max(...xs)]
  }

  async function ruleOnA() {
    await page.locator('.component-list [data-name="A"]').click()
    await page.getByRole('button', { name: 'Fine-mesh selection' }).click()
    await expect(section()).toContainText('Fine mesh (')
    await expect.poll(async () => (await rules()).length).toBeGreaterThan(0)
    // joins belong to the band, which a new rule does not have until it is ticked
    await section().locator('tr.mesh-rule').first().getByRole('checkbox', { name: 'Surrounding band' }).click()
    await expect.poll(async () => (await rules())[0].band).toBe(true)
    return (await rules())[0]
  }

  test('both ends of A are joins; with no extension the band stops at them', async () => {
    const r = await ruleOnA()
    expect(r.band_joins.map((j) => [Math.round(j.at[0] * 1000) / 1000, j.extend_um])).toEqual([[-0.1, 0], [0.1, 0]])
    const [x0, x1] = xRange(r)
    expect(x0).toBeCloseTo(-0.1, 3)
    expect(x1).toBeCloseTo(0.1, 3)
    await expect(section().getByLabel('Join 1 extension')).toHaveValue('0')
    await expect(section().getByLabel('Join 2 extension')).toHaveValue('0')
  })

  test('extending one join moves the band past that join only', async () => {
    await ruleOnA()
    const left = section().getByLabel('Join 1 extension')
    await left.fill('30')
    await left.press('Enter')
    await expect.poll(async () => xRange((await rules())[0])[0]).toBeCloseTo(-0.13, 3) // 30 um past x = -0.1 mm
    const r = (await rules())[0]
    expect(xRange(r)[1]).toBeCloseTo(0.1, 3) // the right end still stops at its join
    expect(r.band_joins.map((j) => j.extend_um)).toEqual([30, 0])
    const right = section().getByLabel('Join 2 extension')
    await right.fill('50')
    await right.press('Enter')
    await expect.poll(async () => xRange((await rules())[0])[1]).toBeCloseTo(0.15, 3)
    expect(xRange((await rules())[0])[0]).toBeCloseTo(-0.13, 3)
    await left.fill('0')
    await left.press('Enter')
    await expect.poll(async () => xRange((await rules())[0])[0]).toBeCloseTo(-0.1, 3)
  })

  test('hovering a join row marks the join in the viewer', async () => {
    await ruleOnA()
    await section().getByLabel('Join 2 extension').hover()
    await expect(viewer(page).locator('line.mesh-join-preview')).toHaveCount(1)
    await page.mouse.move(5, 5)
    await expect(viewer(page).locator('line.mesh-join-preview')).toHaveCount(0)
  })
})
