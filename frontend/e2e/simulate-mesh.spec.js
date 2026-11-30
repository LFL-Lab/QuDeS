// Simulate page: FINE-MESH RULES (the "Fine mesh (n)" section of the Model & GDS tab).
//
// HOW IT WORKS
//  * Without a rule, metal gets no length-based mesh: AEDT refines it adaptively.
//    A fine-mesh rule asks for a maximum element length on chosen metal bodies
//    (and, optionally, on a band of ground plane around them), or on chosen gaps.
//  * Choose what to mesh with the select tool, then press "Fine-mesh selection"
//    (disabled while nothing is selected):
//      - Object mode (key 1): all metal of the selected components;
//      - Metal mode (key 2): the selected metal shapes;
//      - Gap mode (key 3): the selected gaps (cutouts) -> a "gap" rule.
//    The BACKEND proposes one rule per metal body, sized from the geometry
//    (POST /api/design/mesh-rules/propose): length = the body's narrowest feature
//    / 2 (for a 90 um pad: 45 um), and a 10 um ground band with mesh 5 um (band / 2)
//    that is OFF until "Surrounding band" is ticked.
//    Rules get ids m1, m2, ... and names mesh1, mesh2, ...; a body that already
//    has a rule is not proposed again ("The selection already has fine-mesh
//    rules - edit them in the Fine mesh list.").
//  * Proposed lengths are shown LOCKED; the pencil unlocks them, the reset arrow
//    goes back to the proposal. Lengths and the band width must be > 0.
//  * Per rule: "Surrounding band" on/off with its width (per edge) and its own
//    mesh length (half the band width until edited); "Subdivide by width" splits
//    the metal into width classes, each with its own length; "Draw cut lines"
//    lets you draw lines across the metal in the viewer (Enter/double-click ends
//    a line, Esc or "Done drawing" leaves the tool) to split it into regions,
//    each region can then override the length.
//  * Hovering a rule highlights its metal and band in the viewer; clicking the
//    row keeps the highlight. Every change POSTs the full list to
//    /api/design/mesh-rules, and the rules are saved with the design.
//
// Serial, one shared page, state reset before every test.
import { expect, test } from '@playwright/test'
import {
  backendState, clickWorld, openSharedPage, pickTool, pressEscape, resetSetup, viewer,
} from './setup-helpers.js'

test.describe.serial('fine mesh rules', () => {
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

  const section = () => page.getByRole('group', { name: /^Fine mesh/ })
  const addButton = () => page.getByRole('button', { name: 'Fine-mesh selection' })
  const rule = (label) => section().locator('tr.mesh-rule').filter({ hasText: label })
  const rules = async () => (await backendState(page)).design.mesh_rules ?? []
  const input = (scope, label) => scope.locator(`input[aria-label="${label}"]`)
  const selectComponent = (name) => page.locator(`.component-list [data-name="${name}"]`).click()

  // Tick a rule's "Surrounding band" (a new rule has none).
  async function bandOn(scope) {
    const box = scope.getByRole('checkbox', { name: 'Surrounding band' })
    await box.click() // (the box follows the saved rule, so it changes after the save)
    await expect(box).toBeChecked()
    await expect.poll(async () => (await rules())[0].band).toBe(true)
    await expect(input(scope, 'Band width')).toBeEnabled()
  }

  async function addRulesForQ1() {
    await selectComponent('Q1')
    await addButton().click()
    await expect(section()).toContainText('Fine mesh (2)')
  }

  test('the section starts empty and Fine-mesh selection is disabled until something is selected', async () => {
    await expect(section()).toContainText('Fine mesh (0)')
    await expect(addButton()).toBeDisabled()
    await selectComponent('Q1')
    await expect(addButton()).toBeEnabled()
    await selectComponent('Q1') // clicking the selected component again deselects it
    await expect(addButton()).toBeDisabled()
  })

  test('Object mode: Q1 gets one rule per metal body, sized from the pad (45 um mesh, 10 um band at 5 um)', async () => {
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await expect(top).toBeVisible()
    await expect(rule('Q1 · pad_bot')).toBeVisible()
    // Junction shapes, cutouts and the feed line are not part of it.
    await expect(section().locator('tr.mesh-rule')).toHaveCount(2)
    await expect(input(top, 'Mesh length')).toHaveValue('45')
    await expect(top).toContainText('90 µm width ÷ 2')
    await expect(top.getByRole('checkbox', { name: 'Surrounding band' })).not.toBeChecked() // a new rule has no band until asked for
    await expect(input(top, 'Band width')).toHaveValue('10')
    await expect(input(top, 'Band mesh length')).toHaveValue('5')
    const rs = await rules()
    expect(rs.map((r) => [r.id, r.name])).toEqual([['m1', 'mesh1'], ['m2', 'mesh2']])
    expect(rs[0]).toMatchObject({ kind: 'metal', length_um: 45, band: false, band_um: 10, band_mesh_um: 5, subdivide: false })
  })

  test('pressing Fine-mesh selection again does not duplicate: the bodies already have rules', async () => {
    await addRulesForQ1()
    await addButton().click()
    await expect(section()).toContainText('The selection already has fine-mesh rules - edit them in the Fine mesh list.')
    expect(await rules()).toHaveLength(2)
  })

  test('Metal mode: a single clicked shape gets a single rule', async () => {
    await pickTool(page, 'Select Object')
    await page.getByRole('button', { name: 'Choose what the select tool picks' }).click()
    await page.getByRole('menuitemradio', { name: /^Metal/ }).click()
    await clickWorld(page, 0, 0.06) // inside Q1's top pad
    await addButton().click()
    await expect(section()).toContainText('Fine mesh (1)')
    await expect(rule('Q1 · pad_top')).toBeVisible()
    expect((await rules()).map((r) => r.label)).toEqual(['Q1 · pad_top'])
  })

  test('Gap mode: selecting Q1 in the list picks its gaps and makes a "gap" rule', async () => {
    await pickTool(page, 'Select Object')
    await page.getByRole('button', { name: 'Choose what the select tool picks' }).click()
    await page.getByRole('menuitemradio', { name: /^Gap/ }).click()
    await selectComponent('Q1')
    await addButton().click()
    await expect(section()).toContainText('Fine mesh (1)', { timeout: 30_000 })
    const gap = section().locator('tr.mesh-gap')
    await expect(gap).toHaveCount(1)
    await expect(gap).toContainText('solid metal: a vacuum fill as thick as the metal')
    await expect(input(gap, 'Gap mesh length')).toHaveCount(1)
    const [r] = await rules()
    expect(r.kind).toBe('gap')
    expect(r.shapes).toEqual([['Q1', 'rect_pk']])
  })

  test('a proposed mesh length is locked; the pencil edits it, the reset arrow restores the proposal; zero is refused', async () => {
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await expect(input(top, 'Mesh length')).toHaveAttribute('readonly', '')
    await top.getByRole('button', { name: 'Edit mesh length' }).click()
    const len = input(top, 'Mesh length')
    await len.fill('20')
    await len.press('Enter')
    await expect.poll(async () => (await rules())[0].length_um).toBe(20)
    expect((await rules())[0].length_edited).toBe(true)
    await len.fill('0')
    await len.press('Enter')
    await expect(len).toHaveValue('20') // must be > 0: snaps back
    await top.getByRole('button', { name: 'Reset mesh length' }).click()
    await expect.poll(async () => (await rules())[0].length_um).toBe(45)
    expect((await rules())[0].length_edited).toBe(false)
  })

  test('band: off by default (its width and mesh disabled); switched on, a new width re-derives the band mesh (width / 2) until it is edited', async () => {
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await expect(input(top, 'Band width')).toBeDisabled()
    await bandOn(top)
    await input(top, 'Band width').fill('20')
    await input(top, 'Band width').press('Enter')
    await expect.poll(async () => (await rules())[0].band_um).toBe(20)
    expect((await rules())[0].band_mesh_um).toBe(10)
    await expect(input(top, 'Band mesh length')).toHaveValue('10')

    await top.getByRole('checkbox', { name: 'Surrounding band' }).click()
    await expect.poll(async () => (await rules())[0].band).toBe(false)
    await expect(input(top, 'Band width')).toBeDisabled()
  })

  test('gradient band: divisions each get their own width and a mesh length that grows outwards; edited lengths stay', async () => {
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await bandOn(top)
    await input(top, 'Band divisions').fill('3')
    await input(top, 'Band divisions').press('Enter')
    await expect.poll(async () => ((await rules())[0].band_steps ?? []).length).toBe(3)
    // 3 divisions of 10 um: the far edges are 10 / 20 / 30 um from the gap, so the automatic lengths are 5 / 10 / 15
    let r = (await rules())[0]
    expect(r.band_steps.map((s) => [s.width_um, s.mesh_um, s.from_um, s.to_um])).toEqual([[10, 5, 0, 10], [10, 10, 10, 20], [10, 15, 20, 30]])
    expect(r.band_um).toBe(30)
    await expect(top).toContainText('per division')
    // a division of its own width, and one with its own length
    const divisions = section().locator('tr.mesh-division')
    await expect(divisions).toHaveCount(3)
    await divisions.nth(1).locator('input[aria-label="Division 2 width"]').fill('30')
    await divisions.nth(1).locator('input[aria-label="Division 2 width"]').press('Enter')
    await expect.poll(async () => (await rules())[0].band_steps[1].width_um).toBe(30)
    r = (await rules())[0]
    expect(r.band_steps.map((s) => s.mesh_um)).toEqual([5, 20, 25]) // far edges 10 / 40 / 50
    await divisions.nth(2).getByRole('button', { name: 'Edit division 3 mesh length' }).click()
    await divisions.nth(2).locator('input[aria-label="Division 3 mesh length"]').fill('7')
    await divisions.nth(2).locator('input[aria-label="Division 3 mesh length"]').press('Enter')
    await expect.poll(async () => (await rules())[0].band_steps[2].mesh_edited).toBe(true)
    expect((await rules())[0].band_steps.map((s) => s.mesh_um)).toEqual([5, 20, 7])
    // the viewer shows the divisions one by one when the rule is hovered
    await top.locator('td').first().hover()
    await expect(viewer(page).locator('path.mesh-band-step')).toHaveCount(3)
    await divisions.nth(1).hover()
    await expect(viewer(page).locator('path.mesh-band-step.active')).toHaveCount(1)
    // back to a single band
    await page.mouse.move(5, 5)
    await input(top, 'Band divisions').fill('1')
    await input(top, 'Band divisions').press('Enter')
    await expect.poll(async () => ((await rules())[0].band_steps ?? []).length).toBe(1)
    await expect(input(top, 'Band mesh length')).toBeVisible()
  })

  test('metal that touches no other component has no joins to extend', async () => {
    await addRulesForQ1()
    await bandOn(rule('Q1 · pad_top')) // (joins belong to the band)
    expect((await rules())[0].band_joins).toEqual([])
    await expect(rule('Q1 · pad_top').locator('xpath=following-sibling::tr[contains(@class, "mesh-join")]')).toHaveCount(0)
  })

  test('Subdivide by width splits the metal into width classes; more classes can be added and removed', async () => {
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await top.getByRole('checkbox', { name: 'Subdivide by width' }).click()
    await expect.poll(async () => (await rules())[0].subdivide).toBe(true)
    await expect(section().locator('tr.mesh-piece')).toContainText(['narrowest metal'])
    await section().getByRole('button', { name: '+ Add a wider width class' }).click()
    await expect.poll(async () => (await rules())[0].pieces.length).toBe(2)
    const wider = section().getByLabel('Piece 1 width', { exact: true })
    await expect(wider).toBeVisible()
    await section().getByRole('button', { name: 'Remove piece 1' }).click()
    await expect.poll(async () => (await rules())[0].pieces.length).toBe(1)
  })

  test('a division of the band inside the metal keeps its width box on screen, however long its range text', async () => {
    // The name column clips long text with an ellipsis; a division's name cell (swatch, name, width box, "µm (0–w)")
    // wraps so the width box stays visible however long the range text is.
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await top.getByRole('checkbox', { name: 'Subdivide by width' }).click()
    await expect.poll(async () => (await rules())[0].subdivide).toBe(true)
    await section().getByRole('checkbox', { name: 'Band inside the metal' }).first().click()
    await expect.poll(async () => (await rules())[0].metal_band).toBe(true)
    const width = section().getByLabel('Metal division 1 width', { exact: true })
    await width.fill('12.345')
    await width.blur()
    await expect.poll(async () => (await rules())[0].metal_band_steps?.[0]?.width_um).toBe(12.345)
    const row = section().locator('tr.mesh-division').first()
    await expect(row).toContainText('(0–12.345)')
    // nothing of the name cell overflows it: an overflowing cell is painted as "…" (the box is still in the DOM and
    // even clickable, so only the overflow shows it)
    const overflow = await row.locator('td').first().evaluate((td) => td.scrollWidth - td.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('cut lines split a rule\'s metal into regions with their own mesh length; removing the cut merges them back', async () => {
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await top.getByRole('button', { name: 'Draw cut lines' }).click()
    await expect(top.getByRole('button', { name: 'Done drawing' })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Snap to vertices and edges' }).click() // exact clicks, no snapping
    // A vertical line across the top pad (y 15..105 um).
    await clickWorld(page, 0.1, 0.0)
    await clickWorld(page, 0.1, 0.12)
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await rules())[0].cuts?.length).toBe(1)
    await expect(top).toContainText('cut 1')
    const regions = section().locator('tr.mesh-region')
    await expect(regions).toHaveCount(2)

    // A region can override the mesh length; Reset drops the override.
    await regions.nth(0).getByRole('button', { name: 'Edit region 1 mesh length' }).click()
    const r1 = input(regions.nth(0), 'Region 1 mesh length')
    await r1.fill('12')
    await r1.press('Enter')
    await expect.poll(async () => (await rules())[0].overrides?.length).toBe(1)
    expect((await rules())[0].overrides[0].length_um).toBe(12)
    await regions.nth(0).getByRole('button', { name: 'Reset region 1 mesh length' }).click()
    await expect.poll(async () => (await rules())[0].overrides?.length ?? 0).toBe(0)

    await pressEscape(page) // leaves the cut tool
    await expect(top.getByRole('button', { name: 'Draw cut lines' })).toBeVisible()
    await top.getByRole('button', { name: 'Remove cut 1' }).click()
    await expect.poll(async () => (await rules())[0].cuts?.length ?? 0).toBe(0)
    await expect(regions).toHaveCount(0)
  })

  test('hovering a rule highlights its metal and band in the viewer; clicking the row keeps it highlighted', async () => {
    await addRulesForQ1()
    const top = rule('Q1 · pad_top')
    await bandOn(top)
    await top.locator('td').first().hover()
    await expect(viewer(page).locator('.overlay-mesh path')).toHaveCount(1)
    await expect(viewer(page).locator('path.mesh-band-preview')).toHaveCount(1)
    await page.mouse.move(5, 5)
    await expect(viewer(page).locator('.overlay-mesh')).toHaveCount(0)
    await top.locator('td').first().click({ position: { x: 3, y: 3 } })
    await expect(top).toHaveClass(/selected/)
    await page.mouse.move(5, 5)
    await expect(viewer(page).locator('.overlay-mesh path')).toHaveCount(1)
  })

  test('the delete button removes a rule', async () => {
    await addRulesForQ1()
    await section().getByRole('button', { name: 'Delete mesh1' }).click()
    await expect(section()).toContainText('Fine mesh (1)')
    expect((await rules()).map((r) => r.name)).toEqual(['mesh2'])
  })

  test('rules survive a page reload', async () => {
    await addRulesForQ1()
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(section()).toContainText('Fine mesh (2)')
    await expect(rule('Q1 · pad_top')).toBeVisible()
  })
})
