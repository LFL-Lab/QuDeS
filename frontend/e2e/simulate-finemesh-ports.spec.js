// Simulate page: FINE MESH of PORTS and JUNCTIONS (Port select mode + the toolbar's
// Fine mesh button + the "Fine mesh (n)" list of the Model & GDS tab).
//
// HOW IT WORKS
//  * All fine meshing is done in ONE place, the Fine mesh list. The ports table and
//    the junction table have no mesh controls.
//  * The select tool has a fourth kind, "Port" (dropdown entry, key 4). In that mode
//    a click picks a lumped port, a wave port (the dotted line at the chip edge) or a
//    junction; Ctrl/Shift+click adds/removes one; a click on empty space or Esc clears.
//  * The toolbar's Fine mesh button ("Fine-mesh selection") is disabled while nothing
//    is selected. Pressing it asks the backend for a proposal (POST
//    /api/design/mesh-rules/propose) and adds ONE 'port' rule per picked object:
//    labeled 'wave port: <name>' / 'lumped port: <name>' / 'junction: <name>'.
//    The proposed length is half the integration line (a junction: half its smaller
//    side). An object that already has a rule is not added again.
//  * A port rule row: a locked length (pencil edits it, the arrow resets it); a wave
//    port also has "Mesh only around the CPW" (on by default) with four margins.
//    Every edit is POSTed to /api/design/mesh-rules and saved with the design.
//  * While "around CPW only" is on, the viewer draws the wave port's mesh window as a
//    band along it (.port-mesh-band).
//  * No rule = no length mesh for that port (AEDT refines it adaptively). Deleting a
//    port or a junction removes its rule; rules survive a page reload.
//
// Layout of the fixture (mm, y up): lumped port Port1 from the pad (-0.1, 0.06) up to
// (-0.1, 0.3); junction JJ1 on a wire at x = 0.1; wave port Port2 on the CPW end at
// the chip edge (-1, 0). Serial, one shared page, state reset before every test.
import { expect, test } from '@playwright/test'
import {
  backendState, clickWorld, fitView, openSharedPage, openSimTab, pickTool, pressEscape, resetSetup, viewer, worldToScreen,
  zoomInAt,
} from './setup-helpers.js'
import { key } from './viewer-helpers.js'

test.describe.serial('fine mesh of ports and junctions (Port select mode)', () => {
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
  const ruleRow = (label) => section().locator('tr.mesh-port').filter({ hasText: label })
  const rules = async () => (await backendState(page)).design.mesh_rules ?? []
  const portsRows = () => page.locator('.ports-table tbody tr:not(.port-error-row)')

  async function post(url, data) {
    const res = await page.request.post(url, { data })
    expect(res.ok(), `${url}: ${await res.text()}`).toBeTruthy()
  }

  // Lumped port Port1 + junction JJ1 through the API, then the wave port Port2 with the tool.
  async function seed() {
    await post('/api/design/junctions', {
      wires: [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0.1, 0.06], [0.1, 0.3]] }],
      points: [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: [0.1, 0.2], length_um: 2 }],
    })
    await post('/api/design/ports', {
      ports: [{ id: 'p1', name: 'Port1', kind: 'lumped', method: 'line', a: [-0.1, 0.06], b: [-0.1, 0.3], width_um: 10, layer: 1 }],
    })
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await pickTool(page, 'Ports')
    await pickTool(page, 'Wave port')
    await zoomInAt(page, -1, 0)
    await clickWorld(page, -1, 0)
    await expect(portsRows()).toHaveCount(2)
    await fitView(page)
    await openSimTab(page, 'Model & GDS') // the Fine mesh list lives here
    await key(page, '4')
    await expect(page.getByRole('button', { name: 'Select Port' })).toHaveAttribute('aria-pressed', 'true')
  }

  // A click on the lumped port / junction (fitted view) or on the wave port (zoomed view).
  const LUMPED = [-0.1, 0.2]
  const JUNCTION = [0.1, 0.2]
  async function clickAt([x, y], modifier) {
    const p = await worldToScreen(page, x, y)
    await page.mouse.move(p.x, p.y)
    if (modifier) await page.keyboard.down(modifier)
    await page.mouse.click(p.x, p.y)
    if (modifier) await page.keyboard.up(modifier)
  }
  async function clickWave(modifier) {
    await zoomInAt(page, -1, 0)
    await clickAt([-1, 0.03], modifier)
    await fitView(page)
  }
  const selectedKeys = async () =>
    viewer(page).locator('[data-portobj].selected').evaluateAll((els) => els.map((e) => e.getAttribute('data-portobj')).sort())

  // Select all three and press Fine mesh.
  async function meshAll() {
    await clickAt(LUMPED)
    await clickAt(JUNCTION, 'Control')
    await clickWave('Shift')
    await expect.poll(selectedKeys).toEqual(['jj:p1', 'port:p1', 'port:p2'])
    await fineMeshBtn().click()
    await expect(section()).toContainText('Fine mesh (3)')
  }

  test('Port mode (key 4): a click picks a lumped port, a junction or a wave port; Fine mesh is enabled only with a selection', async () => {
    await seed()
    await expect(fineMeshBtn()).toBeDisabled()
    await clickAt(LUMPED)
    await expect.poll(selectedKeys).toEqual(['port:p1'])
    await expect(fineMeshBtn()).toBeEnabled()
    await clickAt(JUNCTION) // a plain click replaces the selection
    await expect.poll(selectedKeys).toEqual(['jj:p1'])
    await clickWave()
    await expect.poll(selectedKeys).toEqual(['port:p2'])
    await expect(fineMeshBtn()).toBeEnabled()
  })

  test('Ctrl and Shift add and remove objects; a click on empty space and Esc clear the selection', async () => {
    await seed()
    await clickAt(LUMPED)
    await clickAt(JUNCTION, 'Control')
    await expect.poll(selectedKeys).toEqual(['jj:p1', 'port:p1'])
    await clickWave('Shift')
    await expect.poll(selectedKeys).toEqual(['jj:p1', 'port:p1', 'port:p2'])
    await clickAt(JUNCTION, 'Control') // toggles it off again
    await expect.poll(selectedKeys).toEqual(['port:p1', 'port:p2'])
    await clickAt([0.5, -0.5]) // empty ground
    await expect.poll(selectedKeys).toEqual([])
    await expect(fineMeshBtn()).toBeDisabled()
    await clickAt(LUMPED)
    await expect.poll(selectedKeys).toEqual(['port:p1'])
    await pressEscape(page)
    await expect.poll(selectedKeys).toEqual([])
    await expect(fineMeshBtn()).toBeDisabled()
    expect(await rules()).toEqual([]) // selecting never creates a rule
  })

  test('Fine mesh adds one rule per object, labeled by kind, with the proposed lengths (half the integration line)', async () => {
    await seed()
    await meshAll()
    await expect(ruleRow('wave port: Port2')).toHaveCount(1)
    await expect(ruleRow('lumped port: Port1')).toHaveCount(1)
    await expect(ruleRow('junction: JJ1')).toHaveCount(1)

    const st = await backendState(page)
    const rs = st.design.mesh_rules
    expect(rs).toHaveLength(3)
    expect(rs.every((r) => r.kind === 'port')).toBe(true)
    const byLabel = Object.fromEntries(rs.map((r) => [r.label, r]))
    const lengthUm = (line) => Math.hypot(line[1][0] - line[0][0], line[1][1] - line[0][1]) * 1000 // mm -> um
    const [lumped, wave] = [st.design.ports.find((p) => p.name === 'Port1'), st.design.ports.find((p) => p.name === 'Port2')]

    const lr = byLabel['lumped port: Port1']
    expect(lr.shapes).toEqual([['port', 'p1']])
    expect(lr.length_um).toBeCloseTo(lengthUm(lumped.line) / 2, 2)
    expect(lr.length_edited).toBe(false)

    const wr = byLabel['wave port: Port2']
    expect(wr.shapes).toEqual([['port', 'p2']])
    expect(wr.length_um).toBeCloseTo(lengthUm(wave.line) / 2, 2) // 6 um gap -> 3 um
    expect(wr.length_um).toBeCloseTo(3, 2)
    expect(wr.local).toBe(true)

    const jr = byLabel['junction: JJ1']
    expect(jr.shapes).toEqual([['jj', 'p1']])
    expect(jr.length_um).toBeGreaterThan(0)
    expect(jr.length_um).toBeCloseTo(jr.feature_um / 2, 2)

    // The list shows the same lengths (locked boxes).
    await expect(ruleRow('lumped port: Port1').getByLabel('Port mesh length', { exact: true })).toHaveValue(String(lr.length_um))
    await expect(ruleRow('wave port: Port2').getByLabel('Port mesh length', { exact: true })).toHaveValue('3')
  })

  test('pressing Fine mesh again for the same objects adds nothing (no duplicate rules)', async () => {
    await seed()
    await clickAt(LUMPED)
    await fineMeshBtn().click()
    await expect(section()).toContainText('Fine mesh (1)')
    await fineMeshBtn().click()
    await expect(section()).toContainText('already has fine-mesh rules')
    expect(await rules()).toHaveLength(1)
    await clickAt(JUNCTION, 'Control') // lumped (has a rule) + junction (new)
    await fineMeshBtn().click()
    await expect(section()).toContainText('Fine mesh (2)')
    expect((await rules()).map((r) => r.label).sort()).toEqual(['junction: JJ1', 'lumped port: Port1'])
  })

  test('a rule\'s length can be edited and reset; the backend keeps the edit', async () => {
    await seed()
    await clickAt(LUMPED)
    await fineMeshBtn().click()
    const row = ruleRow('lumped port: Port1')
    const auto = (await rules())[0].length_um
    await expect(row.getByLabel('Port mesh length', { exact: true })).toHaveAttribute('readonly', '')
    await row.getByRole('button', { name: 'Edit port mesh length' }).click()
    const len = row.getByLabel('Port mesh length', { exact: true })
    await len.fill('7')
    await len.press('Enter')
    await expect.poll(async () => (await rules())[0].length_um).toBe(7)
    expect((await rules())[0].length_edited).toBe(true)
    await len.fill('0') // must be > 0: snaps back
    await len.press('Enter')
    await expect(len).toHaveValue('7')
    await row.getByRole('button', { name: 'Reset port mesh length' }).click()
    await expect.poll(async () => (await rules())[0].length_um).toBeCloseTo(auto, 2)
    expect((await rules())[0].length_edited).toBe(false)
  })

  test('wave port rule: "around CPW only" and the window margins are saved; the viewer shows the window band only while local is on', async () => {
    await seed()
    await clickWave()
    await fineMeshBtn().click()
    const row = ruleRow('wave port: Port2')
    const wave = () => rules().then((rs) => rs.find((r) => r.label === 'wave port: Port2'))
    await expect(row.getByLabel('Mesh only around the CPW', { exact: true })).toBeChecked()
    await expect(viewer(page).locator('.port-mesh-band')).toHaveCount(1) // the window around the CPW
    // Defaults: 6 um past the ground edges, 2 um above / below the metal.
    for (const [side, v] of [['left', '6'], ['right', '6'], ['above', '2'], ['below', '2']]) {
      await expect(row.getByLabel(`Mesh window ${side}`)).toHaveValue(v)
    }

    const left = row.getByLabel('Mesh window left')
    await left.fill('9')
    await left.press('Enter')
    await expect.poll(async () => (await wave()).left_um).toBe(9)
    const below = row.getByLabel('Mesh window below')
    await below.fill('0') // a zero margin is allowed
    await below.press('Enter')
    await expect.poll(async () => (await wave()).below_um).toBe(0)

    await row.getByLabel('Mesh only around the CPW', { exact: true }).click() // whole port sheet
    await expect.poll(async () => (await wave()).local).toBe(false)
    await expect(row.getByLabel('Mesh window left')).toHaveCount(0)
    await expect(viewer(page).locator('.port-mesh-band')).toHaveCount(0)

    await row.getByLabel('Mesh only around the CPW', { exact: true }).click()
    await expect.poll(async () => (await wave()).local).toBe(true)
    await expect(viewer(page).locator('.port-mesh-band')).toHaveCount(1)
    expect((await wave()).left_um).toBe(9) // the margins were kept
  })

  test('a lumped port or junction rule has no window controls', async () => {
    await seed()
    await meshAll()
    for (const label of ['lumped port: Port1', 'junction: JJ1']) {
      await expect(ruleRow(label).getByLabel('Mesh only around the CPW', { exact: true })).toHaveCount(0)
      await expect(ruleRow(label).getByLabel('Mesh window left')).toHaveCount(0)
    }
    await expect(viewer(page).locator('.port-mesh-band')).toHaveCount(1) // only the wave port's
  })

  test('deleting a rule means no mesh again: the port stays, its window band goes', async () => {
    await seed()
    await meshAll()
    // Remove the wave port's rule: its window band is gone, the port is still there.
    const waveRule = (await rules()).find((r) => r.label === 'wave port: Port2')
    await section().getByRole('button', { name: `Delete ${waveRule.name}` }).click()
    await expect(section()).toContainText('Fine mesh (2)')
    expect((await rules()).map((r) => r.label).sort()).toEqual(['junction: JJ1', 'lumped port: Port1'])
    await expect(viewer(page).locator('.port-mesh-band')).toHaveCount(0)
    expect((await backendState(page)).design.ports).toHaveLength(2)
    // Pressing Fine mesh for it again makes a fresh rule.
    await clickWave()
    await fineMeshBtn().click()
    await expect(viewer(page).locator('.port-mesh-band')).toHaveCount(1)
  })

  test('deleting a port removes its rule; deleting the junction removes its rule', async () => {
    await seed()
    await meshAll()
    await openSimTab(page, 'HFSS Driven Modal')
    await page.getByRole('button', { name: 'Delete Port1' }).click()
    await expect.poll(async () => (await rules()).map((r) => r.label).sort()).toEqual(['junction: JJ1', 'wave port: Port2'])
    await openSimTab(page, 'Model & GDS')
    await expect(section()).toContainText('Fine mesh (2)')
    await page.getByRole('group', { name: 'Josephson junctions' }).getByRole('button', { name: 'Delete JJ1' }).click()
    await expect.poll(async () => (await rules()).map((r) => r.label)).toEqual(['wave port: Port2'])
    await expect(section()).toContainText('Fine mesh (1)')
  })

  test('the ports table and the junction table have no mesh controls', async () => {
    await seed()
    await openSimTab(page, 'HFSS Driven Modal')
    const headers = await page.locator('.ports-table thead th').allTextContents()
    expect(headers.join('|')).not.toMatch(/mesh/i)
    await expect(page.getByLabel(/: fine mesh$/)).toHaveCount(0)
    await expect(page.getByLabel(/ mesh length$/)).toHaveCount(0)
    await openSimTab(page, 'Model & GDS')
    const jj = page.getByRole('group', { name: 'Josephson junctions' })
    expect((await jj.locator('thead th').allTextContents()).join('|')).not.toMatch(/mesh/i)
    await expect(jj.getByLabel('Fine mesh JJ1')).toHaveCount(0)
    // Ports in the backend carry no mesh fields either.
    for (const p of (await backendState(page)).design.ports) {
      for (const k of ['mesh_on', 'mesh_um', 'mesh_edited', 'mesh_local']) expect(p, k).not.toHaveProperty(k)
    }
  })

  test('port rules survive a page reload and keep their edits', async () => {
    await seed()
    await meshAll()
    const row = ruleRow('lumped port: Port1')
    await row.getByRole('button', { name: 'Edit port mesh length' }).click()
    await row.getByLabel('Port mesh length', { exact: true }).fill('5')
    await row.getByLabel('Port mesh length', { exact: true }).press('Enter')
    await expect.poll(async () => (await rules()).find((r) => r.label === 'lumped port: Port1').length_um).toBe(5)
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(section()).toContainText('Fine mesh (3)')
    await expect(ruleRow('lumped port: Port1').getByLabel('Port mesh length', { exact: true })).toHaveValue('5')
    await expect(ruleRow('wave port: Port2')).toHaveCount(1)
    await expect(ruleRow('junction: JJ1')).toHaveCount(1)
    await expect(viewer(page).locator('.port-mesh-band')).toHaveCount(1)
  })
})
