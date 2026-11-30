// Simulate page: FINE MESH of the gap an OPEN END makes and of a JUNCTION WIRE.
//
// HOW IT WORKS
//  * Open to ground (tool O) on a metal edge makes a cutout in the ground plane.
//    That cutout is a "virtual shape" (component 'open end', element = the open
//    end's name): Gap mode (key 3) can pick it by clicking inside its dashed box,
//    the selection panel then reads 'open end · open1', and the toolbar's Fine mesh
//    button adds a 'gap' rule labeled 'gap: open end · open1' to the Fine mesh list.
//  * A drawn junction wire is metal in the Ansys model. It is a virtual shape too
//    (component 'jj', element = the wire's name): Metal mode (key 2) picks it
//    ('jj · wire1'), Fine mesh adds a 'metal' rule ('jj · wire1') that has the
//    same options as any metal rule (band, subdivide by width, cut lines + regions).
//  * The virtual shapes are only for picking: Unite / Subtract / Merge into ground
//    refuse them with a message; they are edited in the Model & GDS tab.
//  * Renaming a wire keeps its rule (the rule follows the wire); deleting the wire
//    or the open end removes the rule. Rules are saved with the design: they survive
//    a page reload.
//
// Fixture: the feed CPW ends on the chip edge x = -1 mm; Q1's top pad spans
// y 0.015..0.105 mm. A wire is drawn from the pad (0, 0.06) up to ground (0, 0.45).
// Serial, one shared page, state reset before every test.
import { expect, test } from '@playwright/test'
import {
  backendState, clickWorld, fitView, openSharedPage, pickTool, resetSetup, viewer, zoomInAt,
} from './setup-helpers.js'
import { key, shapesPanel } from './viewer-helpers.js'

test.describe.serial('fine mesh of open-end gaps and junction wires', () => {
  test.describe.configure({ timeout: 120_000 })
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

  const fineMeshBtn = () => page.getByRole('button', { name: 'Fine-mesh selection' })
  const section = () => page.getByRole('group', { name: /^Fine mesh/ })
  const openEnds = () => page.getByRole('group', { name: /^Open ends/ })
  const junctions = () => page.getByRole('group', { name: 'Josephson junctions' })
  const rules = async () => (await backendState(page)).design.mesh_rules ?? []
  const design = async () => (await backendState(page)).design
  const input = (scope, label) => scope.locator(`input[aria-label="${label}"]`)

  async function selectKind(name) {
    await page.getByRole('button', { name: 'Choose what the select tool picks' }).click()
    await page.getByRole('menuitemradio', { name: new RegExp(`^${name}`) }).click()
    await expect(page.getByRole('button', { name: `Select ${name}` })).toHaveAttribute('aria-pressed', 'true')
  }

  // The center of the open end's cutout (a rectangle), from the backend.
  async function openEndCenter() {
    const [o] = (await design()).open_ends
    const ring = o.polygon[0]
    return [ring.reduce((a, p) => a + p[0], 0) / ring.length, ring.reduce((a, p) => a + p[1], 0) / ring.length]
  }

  // Open to ground on the CPW end at the chip edge, then back to the Object tool.
  async function openTheCpwEnd() {
    await pickTool(page, 'Open end')
    await zoomInAt(page, -1, 0)
    await clickWorld(page, -1, 0)
    await expect(openEnds().getByRole('cell', { name: 'open1', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Select Object' }).click()
  }

  // Gap mode, a click inside the dashed box: 'open end · open1' selected, then Fine mesh.
  async function meshTheOpenEnd() {
    await selectKind('Gap')
    const [x, y] = await openEndCenter()
    await clickWorld(page, x, y)
    await expect(shapesPanel(page)).toContainText('open end · open1')
    await fineMeshBtn().click()
    await expect(section()).toContainText('Fine mesh (1)')
  }

  // A wire from the pad into ground (J tool, Enter finishes it) and a junction point on it.
  async function drawWireAndJunction() {
    await pickTool(page, 'Junctions')
    for (const [label, value] of [['Width of new wires', '3'], ['Length of new junctions', '2']]) {
      const box = junctions().getByLabel(label, { exact: true })
      await box.fill(value)
      await box.press('Enter')
    }
    await pickTool(page, 'Draw wire')
    await clickWorld(page, 0, 0.06)
    await clickWorld(page, 0, 0.45)
    await page.keyboard.press('Enter')
    await expect(junctions().getByLabel('Wire name')).toHaveValue('wire1')
    await clickWorld(page, 0, 0.255)
    await expect(junctions().getByLabel('Junction name')).toHaveValue('JJ1')
    await page.getByRole('button', { name: 'Select Object' }).click()
  }

  // Metal mode, a click on the (zoomed-in) wire: 'jj · wire1' selected, then Fine mesh.
  async function meshTheWire() {
    await selectKind('Metal')
    await zoomInAt(page, 0, 0.2)
    await clickWorld(page, 0, 0.2)
    await expect(shapesPanel(page)).toContainText('jj · wire1')
    await fineMeshBtn().click()
    await expect(section()).toContainText('Fine mesh (1)')
  }

  test('Open to ground on the CPW end: the Open ends section is in the Model & GDS tab and lists open1', async () => {
    await openTheCpwEnd()
    await expect(page.getByRole('tab', { name: /^Model & GDS/ })).toHaveAttribute('aria-selected', 'true')
    await expect(openEnds()).toContainText('Open ends (1)')
    await expect(section()).toContainText('Fine mesh (0)') // nothing is meshed by default
    expect(await rules()).toEqual([])
  })

  test('Gap mode: a click inside the open end\'s box selects \'open end · open1\'; Fine mesh adds a gap rule with a region preview (gap_preview)', async () => {
    await openTheCpwEnd()
    await selectKind('Gap')
    await expect(fineMeshBtn()).toBeDisabled()
    const [x, y] = await openEndCenter()
    await clickWorld(page, x, y)
    await expect(shapesPanel(page)).toContainText('open end · open1')
    await expect(fineMeshBtn()).toBeEnabled()
    await fineMeshBtn().click()
    await expect(section()).toContainText('Fine mesh (1)', { timeout: 30_000 })
    const gap = section().locator('tr.mesh-gap')
    await expect(gap).toHaveCount(1)
    await expect(gap).toContainText('gap: open end · open1')
    const [r] = await rules()
    expect(r).toMatchObject({ kind: 'gap', label: 'gap: open end · open1' })
    expect(r.shapes).toEqual([['open end', 'open1']])
    expect(r.length_um).toBeGreaterThan(0)
    // Hovering the rule previews the gap region in the viewer.
    await gap.locator('td').first().hover()
    await expect(viewer(page).locator('path.mesh-band-preview')).toHaveCount(1)
    expect(r.gap_preview?.length).toBeGreaterThan(0)
    // The length is editable like any gap rule's.
    await gap.getByRole('button', { name: 'Edit gap mesh length' }).click()
    await input(gap, 'Gap mesh length').fill('2')
    await input(gap, 'Gap mesh length').press('Enter')
    await expect.poll(async () => (await rules())[0].length_um).toBe(2)
  })

  test('deleting the open end removes its gap rule', async () => {
    await openTheCpwEnd()
    await meshTheOpenEnd()
    await openEnds().getByRole('button', { name: 'Delete open1' }).click()
    await expect(section()).toContainText('Fine mesh (0)')
    expect(await rules()).toEqual([])
  })

  test('the open end\'s gap rule survives a page reload', async () => {
    await openTheCpwEnd()
    await meshTheOpenEnd()
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(section()).toContainText('Fine mesh (1)')
    await expect(section().locator('tr.mesh-gap')).toContainText('gap: open end · open1')
    expect((await rules())[0].shapes).toEqual([['open end', 'open1']])
  })

  test('Metal mode: a click on a junction wire selects \'jj · wire1\'; Fine mesh adds a metal rule with the usual options', async () => {
    await drawWireAndJunction()
    await selectKind('Metal')
    await expect(fineMeshBtn()).toBeDisabled()
    await zoomInAt(page, 0, 0.2)
    await clickWorld(page, 0, 0.2)
    await expect(shapesPanel(page)).toContainText('jj · wire1')
    await fineMeshBtn().click()
    await expect(section()).toContainText('Fine mesh (1)')
    const row = section().locator('tr.mesh-rule').filter({ hasText: 'jj · wire1' })
    await expect(row).toBeVisible()
    await expect(row.getByRole('checkbox', { name: 'Surrounding band' })).toBeVisible()
    await expect(row.getByRole('checkbox', { name: 'Subdivide by width' })).toBeVisible()
    await expect(row.getByRole('button', { name: 'Draw cut lines' })).toBeVisible()
    const [r] = await rules()
    expect(r).toMatchObject({ kind: 'metal', label: 'jj · wire1' })
    expect(r.shapes).toEqual([['jj', 'wire1']])
    expect(r.length_um).toBeCloseTo(1.5, 2) // 3 um wire / 2
  })

  test('cut lines drawn across the wire split it into regions with their own mesh length', async () => {
    await drawWireAndJunction()
    await meshTheWire()
    const row = section().locator('tr.mesh-rule').filter({ hasText: 'jj · wire1' })
    await row.getByRole('button', { name: 'Draw cut lines' }).click()
    await expect(row.getByRole('button', { name: 'Done drawing' })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Snap to vertices and edges' }).click() // exact clicks, no snapping
    // A line across the wire (3 um wide) at y = 0.2 mm; the view is zoomed in on it.
    await clickWorld(page, -0.003, 0.2)
    await clickWorld(page, 0.003, 0.2)
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await rules())[0].cuts?.length).toBe(1)
    await expect(row).toContainText('cut 1')
    const regions = section().locator('tr.mesh-region')
    // The junction's gap already splits the wire in two (above / below y = 0.255); the cut splits the lower part again.
    await expect(regions).toHaveCount(3)
    await regions.nth(0).getByRole('button', { name: 'Edit region 1 mesh length' }).click()
    await input(regions.nth(0), 'Region 1 mesh length').fill('0.8') // its width class already gives 1.5
    await input(regions.nth(0), 'Region 1 mesh length').press('Enter')
    await expect.poll(async () => (await rules())[0].overrides?.length).toBe(1)
    expect((await rules())[0].overrides[0].length_um).toBe(0.8)
    await key(page, 'Escape')
    await row.getByRole('button', { name: 'Remove cut 1' }).click()
    await expect(regions).toHaveCount(0)
  })

  test('renaming the wire keeps its rule (it follows the new name)', async () => {
    await drawWireAndJunction()
    await meshTheWire()
    await openSimTabModel()
    const name = junctions().getByLabel('Wire name')
    await name.fill('lead')
    await name.press('Enter')
    await expect.poll(async () => (await design()).jj_wires[0].name).toBe('lead')
    await expect(section()).toContainText('Fine mesh (1)')
    const [r] = await rules()
    expect(r.shapes).toEqual([['jj', 'lead']])
  })

  test('renaming the wire also renames the rule\'s label in the list', async () => {
    await drawWireAndJunction()
    await meshTheWire()
    await openSimTabModel()
    const name = junctions().getByLabel('Wire name')
    await name.fill('lead')
    await name.press('Enter')
    await expect.poll(async () => (await rules())[0].shapes[0][1]).toBe('lead')
    expect((await rules())[0].label).toContain('lead')
    await expect(section().locator('tr.mesh-rule').filter({ hasText: 'jj · lead' })).toHaveCount(1)
  })

  test('deleting the wire removes its rule (the junction goes with it)', async () => {
    await drawWireAndJunction()
    await meshTheWire()
    await openSimTabModel()
    await junctions().getByRole('button', { name: 'Delete wire1' }).click()
    await expect(section()).toContainText('Fine mesh (0)')
    expect(await rules()).toEqual([])
    expect((await design()).jj_points ?? []).toEqual([])
  })

  test('the wire\'s metal rule survives a page reload', async () => {
    await drawWireAndJunction()
    await meshTheWire()
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(section()).toContainText('Fine mesh (1)')
    await expect(section().locator('tr.mesh-rule').filter({ hasText: 'jj · wire1' })).toHaveCount(1)
  })

  test('Unite and Subtract with a virtual shape selected are refused with a message (the shapes are not changed)', async () => {
    await drawWireAndJunction()
    await selectKind('Metal')
    await clickWorld(page, 0.15, 0.06) // Q1's top pad
    await expect(shapesPanel(page)).toContainText('pad_top')
    await zoomInAt(page, 0, 0.2)
    await page.keyboard.down('Control')
    await clickWorld(page, 0, 0.2) // + the wire
    await page.keyboard.up('Control')
    await expect(shapesPanel(page)).toContainText('jj · wire1')
    const before = (await design()).shapes.length
    for (const op of [/Unite/, /Subtract/]) {
      await shapesPanel(page).getByRole('button', { name: op }).click()
      await expect(shapesPanel(page)).toContainText('cannot be united, subtracted or merged into ground')
    }
    expect((await design()).shapes).toHaveLength(before)
    await fitView(page)
  })

  test('Unite is refused for an open end\'s gap too', async () => {
    await openTheCpwEnd()
    await selectKind('Gap')
    await page.getByRole('button', { name: 'Fit design' }).click()
    await clickWorld(page, 0, 0) // Q1's pocket gap
    await expect(shapesPanel(page)).toContainText('Q1')
    await zoomInAt(page, -1, 0)
    const [x, y] = await openEndCenter()
    await page.keyboard.down('Control')
    await clickWorld(page, x, y)
    await page.keyboard.up('Control')
    await expect(shapesPanel(page)).toContainText('open end · open1')
    await shapesPanel(page).getByRole('button', { name: /Unite/ }).click()
    await expect(shapesPanel(page)).toContainText('cannot be united, subtracted or merged into ground')
  })

  async function openSimTabModel() {
    const tab = page.getByRole('tab', { name: /^Model & GDS/ })
    if ((await tab.getAttribute('aria-selected')) !== 'true') await tab.click()
  }
})
