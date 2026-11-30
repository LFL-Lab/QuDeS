// Simulate page: OPEN ENDS (the O tool).
//
// HOW IT WORKS
//  * An open end is a cutout in the GROUND PLANE next to a picked metal edge,
//    so a CPW that was cut by the simulation region (or that ends on the chip
//    boundary) ends OPEN instead of being shorted by ground. It never removes
//    metal and it only affects the Ansys model (not the Qiskit Metal drawing).
//  * "Open ends (n)" is a section of the Model & GDS settings tab (above "Fine mesh").
//    The viewer's "Open end" tool (key O) switches to that tab. Hovering a metal edge outlines it and the status line says
//    "click to leave it open to ground"; clicking it asks the backend for a
//    proposal (the cutout is sized from the gap next to the edge), which is
//    saved as a new open end (first free id o1, o2, ... and name open1, ...).
//  * The panel lists each open end with its Length (how far the cutout reaches
//    out from the edge, must be > 0) and Side margin (how far it extends past
//    the edge on each side, >= 0), both editable and both re-validated by the
//    backend (POST /api/design/open-ends). Each row can be deleted; hovering a
//    row highlights the red dashed box in the viewer.
//  * The section is always there (hint text differs while the O tool is active).
//    Open ends are saved with the design (they
//    survive a reload and are listed among the edits that "Close" discards).
//
// Fixture: the feed CPW (10 um trace, 6 um gap) ends on the chip edge x = -1 mm.
// Serial, one shared page, state reset before every test.
import { expect, test } from '@playwright/test'
import {
  backendState, clickWorld, openSharedPage, openSimTab, pickTool, resetSetup, viewer, viewerHint, worldToScreen, zoomInAt,
} from './setup-helpers.js'

test.describe.serial('open ends (O tool)', () => {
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

  const panel = () => page.getByRole('group', { name: /^Open ends/ })
  const ends = async () => (await backendState(page)).design.open_ends ?? []

  // Pick the CPW's end edge at the chip boundary (zoomed in: the trace is only 10 um wide).
  async function openTheCpwEnd() {
    await pickTool(page, 'Open end')
    await zoomInAt(page, -1, 0)
    await clickWorld(page, -1, 0)
    await expect(panel().getByRole('cell', { name: 'open1', exact: true })).toBeVisible()
  }

  test('Open ends is a section of the Model & GDS tab; the Open end tool (key O) switches to that tab and shows its hint', async () => {
    await expect(panel()).toContainText('Open ends (0)')
    await expect(panel()).toContainText('Use the Open to ground tool (O)')
    await expect(page.locator('aside').getByText(/Open ends \(/)).toHaveCount(0) // the Open ends section is in the Model & GDS tab
    await openSimTab(page, 'Q3D') // leave the Model & GDS tab
    await expect(panel()).toHaveCount(0)
    await viewer(page).click({ position: { x: 5, y: 5 } })
    await page.keyboard.press('o')
    await expect(page.getByRole('button', { name: 'Open end', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('tab', { name: /^Model & GDS/ })).toHaveAttribute('aria-selected', 'true')
    await expect(panel()).toContainText('Open ends (0)')
    await expect(panel()).toContainText('Click a metal edge in the viewer')
    await panel().hover() // cursor off the viewer: the status line shows the tool's hint
    await expect(viewerHint(page)).toContainText('Click a metal edge')
    await page.getByRole('button', { name: 'Select Object' }).click()
    await expect(panel()).toContainText('Use the Open to ground tool (O)')
  })

  test('hovering a metal edge outlines it and says what a click does', async () => {
    await pickTool(page, 'Open end')
    await zoomInAt(page, -1, 0)
    const p = await worldToScreen(page, -1, 0)
    await page.mouse.move(p.x, p.y)
    await expect(viewerHint(page)).toContainText('click to leave it open to ground')
    await expect(viewer(page).locator('line.open-edge-hover')).toHaveCount(1)
  })

  test('clicking the CPW end proposes a cutout sized from the gap (6 um long, 6 um margin) named open1 (id o1)', async () => {
    await openTheCpwEnd()
    await expect(panel()).toContainText('Open ends (1)')
    await expect(panel().getByLabel('Open-end length')).toHaveValue('6')
    await expect(panel().getByLabel('Open-end side margin')).toHaveValue('6')
    await expect(panel()).toContainText('The red dashed box is removed from the ground plane only')
    const [o] = await ends()
    expect(o).toMatchObject({ id: 'o1', name: 'open1', length_um: 6, margin_um: 6 })
    expect(o.normal[0]).toBeCloseTo(-1, 6) // out of the metal, off the chip
    await expect(viewer(page).locator('.layer-open-ends polygon.open-end')).toHaveCount(1)
  })

  test('a second open end gets the next id and name', async () => {
    await openTheCpwEnd()
    await clickWorld(page, -0.99, 0.005) // the trace's long edge (facing +y), 10 um in from the chip edge
    await expect(panel().getByRole('cell', { name: 'open2', exact: true })).toBeVisible()
    expect((await ends()).map((o) => [o.id, o.name])).toEqual([['o1', 'open1'], ['o2', 'open2']])
  })

  test('length and side margin are editable; zero length and negative margin are refused', async () => {
    await openTheCpwEnd()
    const len = panel().getByLabel('Open-end length')
    await len.fill('30')
    await len.press('Enter')
    await expect.poll(async () => (await ends())[0].length_um).toBe(30)

    const margin = panel().getByLabel('Open-end side margin')
    await margin.fill('0') // a zero margin is allowed
    await margin.press('Enter')
    await expect.poll(async () => (await ends())[0].margin_um).toBe(0)

    await len.fill('0')
    await len.press('Enter')
    await expect(len).toHaveValue('30') // not positive: snaps back
    await margin.fill('-2')
    await margin.press('Enter')
    await expect(margin).toHaveValue('0')
    const [o] = await ends()
    expect([o.length_um, o.margin_um]).toEqual([30, 0])
  })

  test('hovering a row highlights the open end in the viewer; the delete button removes it', async () => {
    await openTheCpwEnd()
    await panel().getByRole('cell', { name: 'open1', exact: true }).hover()
    await expect(viewer(page).locator('polygon.open-end.highlight')).toHaveCount(1)
    await panel().getByRole('button', { name: 'Delete open1' }).click()
    expect(await ends()).toEqual([])
    await expect(viewer(page).locator('.layer-open-ends')).toHaveCount(0)
    await expect(panel()).toContainText('Open ends (0)')
  })

  test('the section keeps listing the open ends after leaving the tool', async () => {
    await openTheCpwEnd()
    await page.getByRole('button', { name: 'Select Object' }).click()
    await expect(panel()).toContainText('Open ends (1)')
  })

  test('open ends survive a page reload and are listed among the edits that Close would discard', async () => {
    await openTheCpwEnd()
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(panel()).toContainText('Open ends (1)')
    let message = ''
    page.once('dialog', async (d) => {
      message = d.message()
      await d.dismiss() // cancel: keep everything
    })
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    await expect.poll(() => message).toContain('1 open end(s)')
    await expect(panel()).toContainText('Open ends (1)')
  })
})
