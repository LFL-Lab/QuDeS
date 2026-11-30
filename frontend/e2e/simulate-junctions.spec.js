// Simulate page: JOSEPHSON JUNCTIONS (the J tool, "Josephson junctions" section
// of the Model & GDS tab, and the Lj / Cj calculators).
//
// HOW IT WORKS
//  * Only junctions DRAWN in the app are simulated - the rect_jj shapes that
//    Qiskit Metal puts in the design are ignored. A junction is a metal WIRE
//    (a PEC lead) plus one or more JUNCTION POINTS placed on it; each point cuts
//    a gap out of the wire, and that gap becomes the lumped RLC / lumped port
//    (eigenmode / driven modal) or is left open (Q3D).
//  * The viewer's "Junctions" tool (key J) opens the "Model & GDS" tab. Its
//    sub-tools: "Draw wire" (click vertices; double-click or Enter finishes;
//    Backspace removes the last vertex; Esc cancels) and "Place junction point"
//    (click on a wire; it snaps to the wire). Finishing a wire switches to the
//    point tool. Nothing is filled in: a wire is drawn with the width set in
//    "Width of new wires" and a point's gap with "Length of new junctions"
//    (here 3 um and 2 um); a SQUID waits for its loop's size.
//  * Draw a wire from a pad into the ground plane; the default integration
//    (current) line of each gap then runs pad -> ground. "Draw" on a junction
//    row lets you draw the line instead (two clicks; only its direction counts),
//    "auto" goes back to pad -> ground.
//  * Every edit POSTs the whole wire and point lists to /api/design/junctions;
//    the backend validates them and answers with the design plus a preview of
//    the junction as it will be built. Errors (e.g. a SQUID loop too narrow) are
//    shown under the tables and nothing changes.
//  * Types: Single junction, Symmetric SQUID (two arms, one shared row of
//    Lj/Cj/Rj), Asymmetric SQUID (one row per arm, A and B). SQUIDs also have a
//    loop size (width x length, in um).
//  * Each junction has Lj (nH), Cj (fF) and an optional Rj (kOhm) - simulation
//    SETTINGS kept in the browser (localStorage) per script, as Ansys quantities
//    like "10nH". Defaults: Lj 10 nH, Cj 0 fF, Rj blank. Two calculators next to
//    Lj and Cj compute them from the junction area and critical-current density.
//  * "As" per junction: Default / Lumped port / RLC boundary (stored in the point
//    as null / 'port' / 'rlc'). Default follows the Driven Modal setting
//    "Junctions as (default)" (named in the option text); eigenmode always uses
//    RLC. Port and RLC junctions can be mixed in one driven-modal design.
//  * The junction tables have NO fine-mesh controls: junctions are meshed by a
//    rule in the Fine mesh list (Port select mode > Fine mesh; see
//    simulate-finemesh-ports.spec.js).
//  * The wires and points are saved with the design and survive a page reload.
//
// Serial, one shared page, state reset before every test (resetSetup).
import { expect, test } from '@playwright/test'
import {
  backendState, clickWorld, flushPendingSettings, openSharedPage, openSimTab, pickTool, pressEscape, resetSetup, storeThickness, viewer, viewerHint, worldToScreen,
} from './setup-helpers.js'

test.describe.serial('junctions (J tool)', () => {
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
    await storeThickness(page, ctx.script) // the substrate and metal thicknesses are the user's: typed before building
  })

  const section = () => page.getByRole('group', { name: 'Josephson junctions' })
  const wires = async () => (await backendState(page)).design.jj_wires ?? []
  const points = async () => (await backendState(page)).design.jj_points ?? []
  const storedSettings = async () => {
    await flushPendingSettings(page) // the page stores an edit a moment after it is made
    return JSON.parse(await page.evaluate((k) => localStorage.getItem(k), `ansysSim.simSettings.v1:${ctx.script}`)).settings
  }

  // A wire from inside Q1's top pad up into the ground plane (Enter finishes it).
  async function drawWire() {
    await pickTool(page, 'Junctions')
    for (const [label, value] of [['Width of new wires', '3'], ['Length of new junctions', '2']]) {
      const box = section().getByLabel(label, { exact: true })
      await box.fill(value)
      await box.press('Enter')
    }
    await pickTool(page, 'Draw wire')
    await clickWorld(page, 0, 0.06)
    await clickWorld(page, 0, 0.45)
    await page.keyboard.press('Enter')
    await expect(section().getByLabel('Wire name')).toHaveValue('wire1')
  }

  // A SQUID's loop size (arm spacing x length, um): the junction becomes a SQUID once both are set.
  async function setLoop(width, length) {
    for (const [label, value] of [['JJ1 loop width', width], ['JJ1 loop length', length]]) {
      const box = section().getByLabel(label)
      await box.fill(String(value))
      await box.press('Enter')
    }
    await expect.poll(async () => (await points())[0].loop_w_um).toBe(width)
  }

  // Place a junction point in the middle of the (only) wire.
  async function placeJunction() {
    await drawWire()
    await expect(page.getByRole('button', { name: 'Place junction point' })).toHaveAttribute('aria-pressed', 'true')
    const [w] = await wires()
    const mid = [(w.points[0][0] + w.points.at(-1)[0]) / 2, (w.points[0][1] + w.points.at(-1)[1]) / 2]
    await clickWorld(page, mid[0], mid[1])
    await expect(section().getByLabel('Junction name')).toHaveValue('JJ1')
  }

  test('the Junction tool (key J) opens the Model & GDS tab; with no wires the section only shows a hint', async () => {
    await openSimTab(page, 'Q3D') // leave the Model & GDS tab
    await viewer(page).click({ position: { x: 5, y: 5 } })
    await page.keyboard.press('j')
    await expect(page.getByRole('button', { name: 'Junctions', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('tab', { name: /^Model & GDS/ })).toHaveAttribute('aria-selected', 'true')
    await expect(section()).toContainText('Draw a wire in the viewer') // the active sub-tool's hint
    await page.getByRole('button', { name: 'Select Object' }).click() // another tool: the generic hint
    await expect(section()).toContainText('Use the Junction tool (J)')
    await expect(section().getByRole('heading', { name: 'Wires' })).toHaveCount(0)
    // Qiskit Metal's own rect_jj is not simulated: no junction rows exist.
    await expect(section().getByLabel('Junction name')).toHaveCount(0)
  })

  test('draw a wire: vertex clicks and Enter save a wire of the width set (3 um) named wire1 on the first layer; the tool switches to points', async () => {
    await drawWire()
    await expect(section().getByLabel('Wire width', { exact: true })).toHaveValue('3')
    await expect(section()).toContainText('Use the point tool and click on a wire.')
    await expect(page.getByRole('button', { name: 'Place junction point' })).toHaveAttribute('aria-pressed', 'true')
    const [w] = await wires()
    expect(w).toMatchObject({ id: 'w1', name: 'wire1', width_um: 3, layer: 1 })
    expect(w.points).toHaveLength(2)
    expect(w.points[1][1]).toBeCloseTo(0.45, 1)
    await expect(viewer(page).locator('.layer-jj .jj-wire')).toHaveCount(1)
  })

  test('a double-click finishes the wire too', async () => {
    await pickTool(page, 'Junctions')
    await section().getByLabel('Width of new wires', { exact: true }).fill('3')
    await section().getByLabel('Width of new wires', { exact: true }).press('Enter')
    await pickTool(page, 'Draw wire')
    await clickWorld(page, 0, 0.06)
    const end = await worldToScreen(page, 0, 0.45)
    await page.mouse.move(end.x, end.y)
    await page.mouse.dblclick(end.x, end.y)
    await expect(section().getByLabel('Wire name')).toHaveValue('wire1')
    expect((await wires())[0].points).toHaveLength(2) // the double-click's repeated vertex is dropped
  })

  test('Backspace removes the last vertex of a wire being drawn; Esc cancels the whole wire', async () => {
    await pickTool(page, 'Junctions')
    await section().getByLabel('Width of new wires', { exact: true }).fill('3')
    await section().getByLabel('Width of new wires', { exact: true }).press('Enter')
    await pickTool(page, 'Draw wire')
    await clickWorld(page, 0, 0.06)
    await clickWorld(page, 0.1, 0.2)
    await clickWorld(page, 0.1, 0.45)
    await expect(viewer(page).locator('.jj-draft')).toHaveCount(1)
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Enter')
    await expect(section().getByLabel('Wire name')).toHaveValue('wire1')
    expect((await wires())[0].points).toHaveLength(2)

    await pickTool(page, 'Draw wire')
    await clickWorld(page, -0.1, 0.06)
    await clickWorld(page, -0.1, 0.2)
    await pressEscape(page)
    await expect(viewer(page).locator('.jj-draft')).toHaveCount(0)
    expect(await wires()).toHaveLength(1)
  })

  test('place a junction point on the wire: JJ1 with the gap length set (2 um), single type, default Lj 10 nH / Cj 0 fF / no Rj', async () => {
    await placeJunction()
    await expect(section().getByLabel('Junction gap length')).toHaveValue('2')
    await expect(section().getByLabel('JJ1 type')).toHaveValue('single')
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Lj', exact: true })).toHaveValue('10')
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Cj', exact: true })).toHaveValue('0')
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Rj', exact: true })).toHaveValue('')
    const [p] = await points()
    expect(p).toMatchObject({ id: 'p1', name: 'JJ1', wire: 'w1', length_um: 2, kind: 'single' })
    // The backend built a preview of the gap and its default (pad -> ground) integration line.
    const st = await backendState(page)
    expect(st.design.jj_preview.points.p1).toHaveLength(1)
    expect(st.design.jj_preview.points.p1[0].drawn).toBeFalsy()
    await expect(section()).toContainText('pad → ground')
  })

  test('editing Lj / Cj / Rj is kept in the settings as Ansys quantities (localStorage) and survives a reload', async () => {
    await placeJunction()
    for (const [label, value] of [['JJ1 Lj', '12'], ['JJ1 Cj', '3.5'], ['JJ1 Rj', '1.2']]) {
      const f = section().getByRole('spinbutton', { name: label, exact: true })
      await f.fill(value)
      await f.press('Enter')
    }
    await expect.poll(async () => (await storedSettings()).model.junctions?.[0]?.lj).toBe('12nH')
    const row = (await storedSettings()).model.junctions[0]
    expect(row).toMatchObject({ key: 'jj/JJ1', lj: '12nH', cj: '3.5fF', rj: '1.2kOhm' })
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await pickTool(page, 'Junctions')
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Lj', exact: true })).toHaveValue('12')
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Cj', exact: true })).toHaveValue('3.5')
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Rj', exact: true })).toHaveValue('1.2')
  })

  test('a negative or non-numeric Lj is not accepted: the box snaps back', async () => {
    await placeJunction()
    const lj = section().getByRole('spinbutton', { name: 'JJ1 Lj', exact: true })
    await lj.fill('-3')
    await lj.press('Enter')
    await expect(lj).toHaveValue('10')
  })

  test('Lj calculator: Lj = Phi0 / (2 pi Jc x area); Calculate puts the result in the box', async () => {
    await placeJunction()
    await section().getByRole('button', { name: 'JJ1 Lj calculator' }).click()
    const dlg = page.getByRole('dialog', { name: 'JJ1 Lj calculator' })
    await expect(dlg).toContainText('Fill in the fields.')
    await expect(dlg.getByRole('button', { name: 'Calculate' })).toBeDisabled()
    await dlg.getByLabel('Length (µm)').fill('2')
    await dlg.getByLabel('Width (µm)').fill('1')
    await dlg.getByLabel('Jc (µA/µm²)', { exact: true }).fill('0.1')
    // area 2 um^2, Ic = 0.2 uA, Lj = 0.32911 / 0.2 = 1.6455 nH
    await expect(dlg).toContainText('Ic = Jc × area = 0.2 µA')
    await expect(dlg).toContainText('1.6455 nH')
    await dlg.getByRole('button', { name: 'Calculate' }).click()
    await expect(dlg).toHaveCount(0)
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Lj', exact: true })).toHaveValue('1.6455')
  })

  test('Lj calculator: a zero Jc is an error and cannot be applied; Esc closes the calculator', async () => {
    await placeJunction()
    await section().getByRole('button', { name: 'JJ1 Lj calculator' }).click()
    const dlg = page.getByRole('dialog', { name: 'JJ1 Lj calculator' })
    await dlg.getByLabel('Length (µm)').fill('2')
    await dlg.getByLabel('Width (µm)').fill('1')
    await dlg.getByLabel('Jc (µA/µm²)', { exact: true }).fill('0')
    await expect(dlg).toContainText('Length, width and Jc must be positive numbers.')
    await expect(dlg.getByRole('button', { name: 'Calculate' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dlg).toHaveCount(0)
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Lj', exact: true })).toHaveValue('10')
  })

  test('Cj calculator: capacitance per area is interpolated between two (Jc, C/A) points, times the area', async () => {
    await placeJunction()
    await section().getByRole('button', { name: 'JJ1 Cj calculator' }).click()
    const dlg = page.getByRole('dialog', { name: 'JJ1 Cj calculator' })
    await dlg.getByLabel('Length (µm)').fill('2')
    await dlg.getByLabel('Width (µm)').fill('1')
    await dlg.getByLabel('Jc (µA/µm²)', { exact: true }).fill('0.1')
    await dlg.getByLabel('Point 1: Jc (µA/µm²)').fill('0.05')
    await dlg.getByLabel('Point 1: C/A (fF/µm²)').fill('50')
    await dlg.getByLabel('Point 2: Jc (µA/µm²)').fill('0.2')
    await dlg.getByLabel('Point 2: C/A (fF/µm²)').fill('100')
    // C/A at Jc 0.1: 50 + 50 x (0.05 / 0.15) = 66.6667 fF/um^2; x 2 um^2 = 133.3333 fF
    await expect(dlg).toContainText('66.6667 fF/µm²')
    await expect(dlg).toContainText('133.3333 fF')
    await dlg.getByRole('button', { name: 'Calculate' }).click()
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Cj', exact: true })).toHaveValue('133.3333')
  })

  test('Cj calculator: two points with the same Jc are rejected', async () => {
    await placeJunction()
    await section().getByRole('button', { name: 'JJ1 Cj calculator' }).click()
    const dlg = page.getByRole('dialog', { name: 'JJ1 Cj calculator' })
    for (const [l, v] of [['Length (µm)', '2'], ['Width (µm)', '1'], ['Jc (µA/µm²)', '0.1'], ['Point 1: Jc (µA/µm²)', '0.1'],
      ['Point 1: C/A (fF/µm²)', '50'], ['Point 2: Jc (µA/µm²)', '0.1'], ['Point 2: C/A (fF/µm²)', '60']]) {
      await dlg.getByLabel(l, { exact: true }).fill(v)
    }
    await expect(dlg).toContainText('The two points need different Jc values.')
    await expect(dlg.getByRole('button', { name: 'Calculate' })).toBeDisabled()
  })

  test('wire and junction geometry is editable: width, gap length, names', async () => {
    await placeJunction()
    const width = section().getByLabel('Wire width', { exact: true })
    await width.fill('6')
    await width.press('Enter')
    await expect.poll(async () => (await wires())[0].width_um).toBe(6)
    const gap = section().getByLabel('Junction gap length')
    await gap.fill('8')
    await gap.press('Enter')
    await expect.poll(async () => (await points())[0].length_um).toBe(8)
    const name = section().getByLabel('Junction name')
    await name.fill('Alice')
    await name.press('Enter')
    await expect.poll(async () => (await points())[0].name).toBe('Alice')
    // The settings row follows the junction's name.
    await expect(section().getByRole('spinbutton', { name: 'Alice Lj', exact: true })).toHaveValue('10')
  })

  test('a zero wire width is ignored (the box snaps back)', async () => {
    await placeJunction()
    const width = section().getByLabel('Wire width', { exact: true })
    await width.fill('0')
    await width.press('Enter')
    await expect(width).toHaveValue('3')
    expect((await wires())[0].width_um).toBe(3)
  })

  test('Symmetric SQUID: waits for its loop size (nothing filled in), then keeps ONE row of values', async () => {
    await placeJunction()
    await section().getByLabel('JJ1 type').selectOption('squid_sym')
    await expect(section().getByLabel('JJ1 loop width')).toHaveValue('')
    await expect(section()).toContainText("Set the loop's size to make it a SQUID")
    expect((await points())[0].kind).toBe('single') // not yet
    await setLoop(9, 12)
    await expect(section().getByLabel('JJ1 loop width')).toHaveValue('9')
    await expect(section().getByLabel('JJ1 loop length')).toHaveValue('12')
    await expect(section().getByRole('spinbutton', { name: 'JJ1 A Lj', exact: true })).toHaveCount(0)
    await expect(section().getByRole('spinbutton', { name: 'JJ1 Lj', exact: true })).toBeVisible()
    // Each arm has its own integration line (A and B).
    await expect(section().getByRole('button', { name: /Draw the integration line of JJ1 A/ })).toBeVisible()
    await expect(section().getByRole('button', { name: /Draw the integration line of JJ1 B/ })).toBeVisible()
    expect((await points())[0].kind).toBe('squid_sym')
    // Two junction sheets are built (one per arm).
    const st = await backendState(page)
    expect(st.design.jj_preview.points.p1).toHaveLength(2)
    // The Model tab's own settings list shows the shared row's meaning.
    expect((await storedSettings()).model.junctions.map((r) => r.key)).toEqual(['jj/JJ1'])
  })

  test('Asymmetric SQUID: one row of Lj / Cj / Rj per junction, A and B', async () => {
    await placeJunction()
    await section().getByLabel('JJ1 type').selectOption('squid_asym')
    await setLoop(9, 12)
    for (const arm of ['A', 'B']) {
      await expect(section().getByRole('spinbutton', { name: `JJ1 ${arm} Lj`, exact: true })).toHaveValue('10')
      await expect(section().getByRole('spinbutton', { name: `JJ1 ${arm} Cj`, exact: true })).toHaveValue('0')
    }
    const a = section().getByRole('spinbutton', { name: 'JJ1 A Lj', exact: true })
    await a.fill('9')
    await a.press('Enter')
    const b = section().getByRole('spinbutton', { name: 'JJ1 B Lj', exact: true })
    await b.fill('11')
    await b.press('Enter')
    await expect.poll(async () => (await storedSettings()).model.junctions.map((r) => r.lj)).toEqual(['9nH', '11nH'])
    expect((await storedSettings()).model.junctions.map((r) => r.key)).toEqual(['jj/JJ1/a', 'jj/JJ1/b'])
  })

  test('a SQUID loop that is not wider than its arms is rejected by the backend, with its message', async () => {
    await placeJunction()
    await section().getByLabel('JJ1 type').selectOption('squid_sym')
    await setLoop(9, 12)
    const w = section().getByLabel('JJ1 loop width')
    await w.fill('2') // the arms are 3 um wide
    await w.press('Enter')
    await expect(section()).toContainText('the SQUID loop must be wider than its arms (3 um)')
    expect((await points())[0].loop_w_um).toBe(9) // unchanged
    const h = section().getByLabel('JJ1 loop length')
    await h.fill('5') // needs 2 x 3 + 2 = 8 um
    await h.press('Enter')
    await expect(section()).toContainText('must be at least 8 um long')
  })

  test('integration line: Draw + two clicks stores a drawn line; "auto" goes back to pad -> ground; Esc cancels drawing', async () => {
    await placeJunction()
    const draw = section().getByRole('button', { name: 'Draw the integration line of JJ1' })
    await draw.click()
    await expect(draw).toHaveAttribute('aria-pressed', 'true')
    await expect(section()).toContainText('Click the two ends of the integration line')
    await pressEscape(page)
    await expect(draw).toHaveAttribute('aria-pressed', 'false')
    expect((await points())[0].lines_user).toEqual([null])

    await draw.click()
    await clickWorld(page, 0.1, 0.15)
    await clickWorld(page, 0.1, 0.3)
    await expect(section()).toContainText('drawn')
    const [p] = await points()
    expect(p.lines_user[0]).toHaveLength(2)
    const st = await backendState(page)
    expect(st.design.jj_preview.points.p1[0].drawn).toBe(true)
    await section().getByRole('button', { name: 'auto', exact: true }).click()
    await expect(section()).toContainText('pad → ground')
    expect((await points())[0].lines_user).toEqual([null])
  })

  test('the junction table has no fine-mesh column or controls; its columns (incl. "As") are intact', async () => {
    await placeJunction()
    const headers = await section().locator('thead th').allTextContents()
    expect(headers.join('|')).not.toMatch(/mesh/i)
    for (const h of ['Name', 'Wire', 'Type', 'As', 'Gap (µm)', 'Integration line', 'Lj (nH)', 'Cj (fF)', 'Rj (kΩ)']) {
      expect(headers.some((t) => t.trim().startsWith(h)), h).toBe(true)
    }
    await expect(section().getByLabel('Fine mesh JJ1')).toHaveCount(0)
    await expect(section().locator('input[aria-label$="mesh length"]')).toHaveCount(0)
    await expect(section().getByLabel('JJ1 as')).toBeVisible()
    const p = (await points())[0]
    for (const k of ['mesh', 'mesh_pec_um', 'mesh_jj_um', 'mesh_pec_edited', 'mesh_jj_edited']) expect(p, k).not.toHaveProperty(k)
    expect(p).toHaveProperty('as', null)
    await expect(viewer(page).locator('.jj-pec-mesh')).toHaveCount(0) // a junction has no PEC mesh region
  })

  test('"As": each junction is a lumped port, an RLC boundary or follows the Driven Modal default; stored in the point and kept over a reload', async () => {
    await placeJunction()
    const as = section().getByLabel('JJ1 as')
    await expect(as).toHaveValue('') // new junctions follow the default
    await expect(as.locator('option').first()).toHaveText('Default (port)')
    expect((await points())[0].as).toBeNull()
    await as.selectOption('rlc')
    await expect.poll(async () => (await points())[0].as).toBe('rlc')
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await pickTool(page, 'Junctions')
    await expect(section().getByLabel('JJ1 as')).toHaveValue('rlc')
    await section().getByLabel('JJ1 as').selectOption('port')
    await expect.poll(async () => (await points())[0].as).toBe('port')
    await section().getByLabel('JJ1 as').selectOption('') // back to Default
    await expect.poll(async () => (await points())[0].as).toBeNull()
  })

  test('"As": the Default option names the Driven Modal setting "Junctions as (default)", which says junctions can override it', async () => {
    await placeJunction()
    const dm = await openSimTab(page, 'HFSS Driven Modal')
    await expect(dm.locator('.sim-help[title*="junction can override it"]')).toHaveCount(1)
    await dm.getByLabel('Junctions as (default)').selectOption('rlc')
    await page.getByRole('tab', { name: /^Model & GDS/ }).click()
    await expect(section().getByLabel('JJ1 as').locator('option').first()).toHaveText('Default (RLC)')
    await expect(section().getByLabel('JJ1 as')).toHaveValue('')
    await (await openSimTab(page, 'HFSS Driven Modal')).getByLabel('Junctions as (default)').selectOption('port')
    await page.getByRole('tab', { name: /^Model & GDS/ }).click()
    await expect(section().getByLabel('JJ1 as').locator('option').first()).toHaveText('Default (port)')
  })

  test('hovering a wire or junction row highlights it in the viewer', async () => {
    await placeJunction()
    await section().getByLabel('Wire name').hover()
    await expect(viewer(page).locator('.jj-wire.highlight')).toHaveCount(1)
    await section().getByLabel('Junction name').hover()
    await expect(viewer(page).locator('.jj-point.highlight')).toHaveCount(1)
  })

  test('the point tool tells you what is under the cursor; a click away from any wire places nothing', async () => {
    await drawWire()
    const [w] = await wires()
    const on = await worldToScreen(page, w.points[0][0], (w.points[0][1] + w.points[1][1]) / 2)
    await page.mouse.move(on.x, on.y)
    await expect(viewerHint(page)).toContainText('on wire1')
    await expect(viewerHint(page)).toContainText('click to place a junction')
    await clickWorld(page, 0.5, 0.5) // far from the wire
    expect(await points()).toEqual([])
  })

  test('deleting a junction keeps the wire; deleting the wire removes its junctions', async () => {
    await placeJunction()
    await section().getByRole('button', { name: 'Delete JJ1' }).click()
    await expect(section().getByLabel('Junction name')).toHaveCount(0)
    expect(await points()).toEqual([])
    expect(await wires()).toHaveLength(1)
    // Put one back, then delete the wire.
    const [w] = await wires()
    await pickTool(page, 'Place junction point')
    await clickWorld(page, w.points[0][0], (w.points[0][1] + w.points[1][1]) / 2)
    await expect(section().getByLabel('Junction name')).toHaveValue('JJ1')
    await section().getByRole('button', { name: 'Delete wire1' }).click()
    await expect(section().getByLabel('Wire name')).toHaveCount(0)
    expect(await wires()).toEqual([])
    expect(await points()).toEqual([])
  })

  test('wires and junctions survive a page reload', async () => {
    await placeJunction()
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await pickTool(page, 'Junctions')
    await expect(section().getByLabel('Wire name')).toHaveValue('wire1')
    await expect(section().getByLabel('Junction name')).toHaveValue('JJ1')
    await expect(viewer(page).locator('.layer-jj .jj-point')).toHaveCount(1)
  })
})
