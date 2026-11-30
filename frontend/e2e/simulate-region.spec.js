// Simulate page: the SIMULATION REGION ("Simulation region" panel in the side
// column, and the viewer's Cut tool, key C).
//
// HOW IT WORKS
//  * By default the whole chip is simulated ("Simulating the full chip."). A
//    region restricts the model to part of the chip; the viewer then shows only
//    that part (the "Show" switch Region / Full chip flips the viewer, not the
//    simulation), and everything downstream - GDS export, ports, open ends,
//    junctions - uses the region.
//  * Two methods (tabs in the panel):
//      - "Selected objects": pick components with the Object select tool (click,
//        or Ctrl/Shift+click for more, or use the component list); only those
//        objects are simulated, in their bounding box (their cutouts' box), with
//        ground everywhere else in that box.
//      - "Cut lines": draw horizontal / vertical lines across the chip with the
//        Cut tool ("Draw cut lines"), press "Pick piece to keep" (needs at least
//        one line) and click the piece to simulate. Geometry is clipped at the
//        lines.
//  * "Extra ground plane beyond each side (um)" adds ground around the region on
//    each side (>= 0). With cut lines, metal cut at an extended side touches the
//    added ground (that end is shorted) - use open ends to leave it open.
//  * "Apply region" (enabled only when there is something to apply) POSTs the
//    region to /api/design/region; the backend validates it and replies with the
//    clipped design, the full design and the region rectangle(s) (inner = the kept
//    piece, outer = with the extra ground). Errors are shown in the panel. The
//    panel's "Full chip" button clears the region.
//  * The region is saved with the design, so it survives a page reload.
//
// Serial, one shared page, state reset before every test.
import { expect, test } from '@playwright/test'
import { backendState, clickWorld, openSharedPage, pickTool, resetSetup, viewer } from './setup-helpers.js'

test.describe.serial('simulation region', () => {
  test.describe.configure({ timeout: 90_000 }) // real backend; slow when the machine is busy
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
  })

  const panel = () => page.locator('section.region-panel')
  const status = () => panel().locator('.region-status')
  const apply = () => panel().getByRole('button', { name: 'Apply region' })
  const resetToFull = () => panel().locator('.region-actions').getByRole('button', { name: 'Full chip' })
  const regionOf = async () => (await backendState(page)).region
  const componentsHeading = () => page.locator('.component-section h3')

  async function applyQ1Region(extra = {}) {
    await page.locator('.component-list [data-name="Q1"]').click()
    for (const [side, um] of Object.entries(extra)) await panel().getByLabel(`Extra ground ${side} (µm)`).fill(String(um))
    await apply().click()
    await expect(status()).toContainText('Simulating 1 object')
  }

  test('the default is the full chip; with no objects selected Apply is disabled', async () => {
    await expect(status()).toHaveText('Simulating the full chip.')
    await expect(panel()).toContainText('No objects selected.')
    await expect(apply()).toBeDisabled()
    await expect(resetToFull()).toHaveCount(0)
    expect(await regionOf()).toBeNull()
  })

  test('Selected objects: the selection is listed as chips and Apply simulates only those objects, in their bounding box', async () => {
    await page.locator('.component-list [data-name="Q1"]').click()
    await expect(panel().locator('.region-chip')).toHaveText(['Q1'])
    await expect(apply()).toBeEnabled()
    await apply().click()
    await expect(status()).toContainText('Simulating 1 object')
    await expect(status()).toContainText('650 µm × 650 µm') // Q1's pocket cutout is 650 um square
    await expect(status()).toContainText('(Q1)')
    const region = await regionOf()
    expect(region).toMatchObject({ method: 'objects', components: ['Q1'] })
    expect(region.outer).toEqual([-0.325, -0.325, 0.325, 0.325])
    expect(region.inner).toEqual(region.outer) // no extra ground yet
    // Only Q1 is left in the simulated design.
    await expect(page.locator('.toolbar-status')).toContainText('1 components')
    await expect(componentsHeading()).toContainText('(1)')
    await expect(resetToFull()).toBeVisible()
  })

  test('extra ground per side grows the outer rectangle; the inner one stays the objects\' box', async () => {
    await applyQ1Region({ left: 100, top: 50 })
    const region = await regionOf()
    expect(region.inner).toEqual([-0.325, -0.325, 0.325, 0.325])
    expect(region.outer[0]).toBeCloseTo(-0.425, 6)
    expect(region.outer[3]).toBeCloseTo(0.375, 6)
    expect(region.outer[1]).toBeCloseTo(-0.325, 6)
    expect(region.extend).toMatchObject({ left: 100, top: 50, right: 0, bottom: 0 })
    await expect(status()).toContainText('750 µm × 700 µm')
  })

  test('a negative extra ground is refused by the backend, and the region stays as it was', async () => {
    await page.locator('.component-list [data-name="Q1"]').click()
    await panel().getByLabel('Extra ground left (µm)').fill('-5')
    await apply().click()
    await expect(panel().locator('.region-error')).toContainText('negative')
    await expect(status()).toHaveText('Simulating the full chip.')
    expect(await regionOf()).toBeNull()
  })

  test('the Show switch flips the viewer between the region and the full chip without changing the simulation', async () => {
    await applyQ1Region()
    const show = panel().getByRole('group', { name: 'Show' })
    await show.getByRole('button', { name: 'Full chip' }).click()
    await expect(componentsHeading()).toContainText('(2)') // the whole chip is drawn again
    await expect(viewer(page).locator('rect.region-inner')).toHaveCount(1) // ... with the region outlined
    await show.getByRole('button', { name: 'Region', exact: true }).click()
    await expect(componentsHeading()).toContainText('(1)')
    expect(await regionOf()).not.toBeNull()
  })

  test('"Full chip" clears the region', async () => {
    await applyQ1Region()
    await resetToFull().click()
    await expect(status()).toHaveText('Simulating the full chip.')
    await expect(page.locator('.toolbar-status')).toContainText('2 components')
    expect(await regionOf()).toBeNull()
  })

  test('Cut lines: Pick piece needs a line; lines are listed; the picked piece is applied (geometry clipped at the line)', async () => {
    await panel().getByRole('tab', { name: 'Cut lines' }).click()
    await expect(panel().getByRole('button', { name: 'Pick piece to keep' })).toBeDisabled()
    await expect(apply()).toBeDisabled()

    await panel().getByRole('button', { name: 'Draw cut lines' }).click()
    await expect(page.getByRole('button', { name: 'Cut chip' })).toHaveAttribute('aria-pressed', 'true')
    // A vertical line at x = -0.5 mm: two clicks, the second is constrained to vertical.
    await clickWorld(page, -0.5, 0.5)
    await clickWorld(page, -0.5, 0.8)
    await expect(panel().locator('.cut-list')).toContainText('Vertical at x =')
    await expect(panel().getByRole('button', { name: 'Pick piece to keep' })).toBeEnabled()
    await expect(apply()).toBeDisabled() // no piece chosen yet

    await panel().getByRole('button', { name: 'Pick piece to keep' }).click()
    await expect(panel().getByRole('button', { name: 'Click a piece…' })).toBeVisible()
    await clickWorld(page, 0.5, 0.5) // the right-hand piece, x from -0.5 to 1
    await expect(panel()).toContainText('Keeping a piece of')
    await expect(apply()).toBeEnabled()
    await apply().click()
    await expect(status()).toContainText('Simulating a cut-out piece')
    const region = await regionOf()
    expect(region.method).toBe('cut')
    expect(region.inner[0]).toBeCloseTo(-0.5, 6)
    expect(region.inner.slice(1)).toEqual([-1, 1, 1])
    // Q1 is whole, the feed (x -1 .. -0.45) is clipped to x -0.5 .. -0.45.
    const d = (await backendState(page)).design
    expect(d.components.map((c) => c.name).sort()).toEqual(['Q1', 'feed'])
    const feed = d.shapes.find((s) => s.component === 'feed' && s.element === 'trace')
    const xs = feed.polygons[0][0].map((p) => p[0])
    expect(Math.min(...xs)).toBeCloseTo(-0.5, 6)
    // The tool returns to the plain select tool after applying.
    await expect(page.getByRole('button', { name: 'Cut chip' })).toHaveAttribute('aria-pressed', 'false')
  })

  test('removing a cut line drops the picked piece; "clear all cuts" removes every line', async () => {
    await panel().getByRole('tab', { name: 'Cut lines' }).click()
    await panel().getByRole('button', { name: 'Draw cut lines' }).click()
    await clickWorld(page, -0.5, 0.5)
    await clickWorld(page, -0.5, 0.8)
    await clickWorld(page, -0.3, 0.6) // a horizontal one: y = 0.6
    await clickWorld(page, 0.3, 0.6)
    await expect(panel().locator('.cut-list li')).toHaveCount(3) // vertical, horizontal, "clear all cuts"
    await panel().getByRole('button', { name: 'Pick piece to keep' }).click()
    await clickWorld(page, 0.5, -0.5)
    await expect(panel()).toContainText('Keeping a piece of')
    await panel().getByRole('button', { name: 'Remove cut' }).first().click()
    await expect(panel()).not.toContainText('Keeping a piece of')
    await panel().getByRole('button', { name: 'clear all cuts' }).click()
    await expect(panel().locator('.cut-list')).toHaveCount(0)
  })

  test('with cut lines, extra ground on a side warns that cut metal there is shorted', async () => {
    await panel().getByRole('tab', { name: 'Cut lines' }).click()
    await expect(panel()).not.toContainText('touches the added ground')
    await panel().getByLabel('Extra ground right (µm)').fill('20')
    await expect(panel()).toContainText('Metal cut at an extended side touches the added ground there')
  })

  test('the region survives a page reload', async () => {
    await applyQ1Region({ right: 30 })
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(status()).toContainText('Simulating 1 object')
    await expect(panel().getByLabel('Extra ground right (µm)')).toHaveValue('30')
    await expect(page.locator('.toolbar-status')).toContainText('1 components')
  })

  test('the GDS export uses the region: fewer shapes than the full chip', async () => {
    const settings = { model: { project_name: 'region_gds', project_dir: '', gds_file: '', top_cell: 'TOP', ground_as_metal: true, junction_layer: 14 } }
    const full = await (await page.request.post('/api/sim/export-gds', { data: { settings } })).json()
    await applyQ1Region()
    const part = await (await page.request.post('/api/sim/export-gds', { data: { settings } })).json()
    // Full chip: ground + feed trace + 2 pads. Region (Q1 only, no extra ground): no ground plane, 2 pads.
    expect(Object.values(full.layers).reduce((a, b) => a + b, 0)).toBeGreaterThan(Object.values(part.layers).reduce((a, b) => a + b, 0))
    await pickTool(page, 'Select Object')
  })
})
