// Simulate page: HFSS Driven Modal PORTS drawn in the viewer (the P tool).
//
// HOW IT WORKS
//  * The viewer toolbar has a "Ports" tool (key P). Picking it opens the
//    "HFSS Driven Modal" settings tab, where a section "Ports drawn in the
//    viewer (n)" lists the ports; it also shows a hint for the active sub-tool.
//  * Three sub-tools (toolbar buttons that appear next to Ports):
//      - "Lumped port"            two clicks (signal end, ground end) make a
//                                 lumped port rectangle, 10 um wide to start
//                                 (method 'line', listed as "lumped · drawn").
//      - "Lumped port from a metal edge"   click a metal edge: the BACKEND
//                                 proposes the port that reaches from the edge,
//                                 in-plane, to the ground plane (method 'edge';
//                                 its Length is what is proposed).
//      - "Wave port"              click a CPW end (or the chip outline) on the
//                                 chip-region boundary: the backend sizes the
//                                 port from the CPW there (8 x the CPW span) or,
//                                 on the bare chip outline, 200 x 200 um.
//    A wave port also has an integration line: automatic (trace edge to ground
//    across the CPW's right-hand gap) or drawn with the row's "Draw" button.
//  * Every change POSTs the whole port list to /api/design/ports; the backend
//    validates it, recomputes the footprint / integration line / error, and
//    the answer redraws the viewer. A rejected list shows the backend's
//    message under the table and changes nothing.
//  * New ports get the first free id (p1, p2, ...) and name (Port1, Port2, ...).
//  * Each port can be renormalized to an impedance (default 50 ohm) and
//    de-embedded (wave ports: by a distance in um).
//  * Ports are validated against the design AS SIMULATED: with a simulation
//    region a wave port must sit on the region edge and a lumped port inside
//    it, else the row gets a red error.
//  * Ports are saved with the design (backend cache), so they survive a page
//    reload and the toolbar's Reload (re-run of the script).
//
// The fixture design (fixtures/e2e_design.py): Q1's top pad has its top edge at
// y = 0.105 mm facing ground 220 um above it; the CPW 'feed' ends on the chip
// edge x = -1 mm at y = 0.
//
// The specs run serially on ONE loaded page; every test starts from "no
// ports" (resetSetup), so they do not depend on each other or on order.
import { expect, test } from '@playwright/test'
import {
  backendState, clickWorld, openSharedPage, pickTool, pressEscape, resetSetup, viewer, viewerHint,
  worldToScreen, zoomInAt,
} from './setup-helpers.js'

test.describe.serial('ports (P tool)', () => {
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

  const rows = () => page.locator('.ports-table tbody tr:not(.port-error-row)')
  const backendPorts = async () => (await backendState(page)).design.ports ?? []
  const portsSection = () => page.getByRole('group', { name: /Ports drawn in the viewer/ })

  // Draw a lumped port by two clicks: from the middle of Q1's top pad up into the ground.
  async function drawLumpedLine() {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Lumped port')
    await clickWorld(page, 0, 0.06)
    await clickWorld(page, 0, 0.45)
    await expect(rows()).toHaveCount(1)
  }

  // A wave port on the CPW end at the chip edge (the zoom makes the 10 um trace wide enough to click).
  async function placeWavePort() {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Wave port')
    await zoomInAt(page, -1, 0)
    await clickWorld(page, -1, 0)
    await expect(rows()).toHaveCount(1)
  }

  test('the Port tool (key P) opens the Driven Modal tab with an empty ports list and a hint', async () => {
    await page.getByRole('tab', { name: /^Model & GDS/ }).click()
    await viewer(page).click({ position: { x: 5, y: 5 } }) // focus the page body, not a field
    await page.keyboard.press('p')
    await expect(page.getByRole('button', { name: 'Ports', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('tab', { name: 'HFSS Driven Modal settings', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('combobox', { name: 'Simulation to build' })).toHaveValue('drivenmodal') // the Port tool picks Driven Modal
    await expect(portsSection()).toBeVisible()
    await expect(page.getByText('Ports drawn in the viewer (0)')).toBeVisible()
    await expect(portsSection()).toContainText('Click the two ends of the port line')
    // The three sub-tools appear beside the Ports button; lumped-line is the default.
    for (const t of ['Lumped port', 'Lumped port from a metal edge', 'Wave port']) {
      await expect(page.getByRole('toolbar', { name: 'Viewer tools' }).getByRole('button', { name: t, exact: true })).toBeVisible()
    }
    await expect(page.getByRole('button', { name: 'Lumped port', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(rows()).toHaveCount(0)
  })

  test('each sub-tool shows its own hint in the viewer status line and the ports panel', async () => {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Lumped port from a metal edge')
    await expect(portsSection()).toContainText('Click a metal edge, e.g. a launch pad end')
    await pickTool(page, 'Wave port')
    await expect(portsSection()).toContainText('Click a CPW end (or the chip outline)')
    await pickTool(page, 'Lumped port')
    await expect(portsSection()).toContainText('Click the two ends of the port line')
    await expect(viewerHint(page)).toContainText('Click the two ends of a lumped port line')
  })

  test('lumped port: two clicks (pad to ground) add a 10 um wide "lumped - drawn" port named Port1 (id p1)', async () => {
    await drawLumpedLine()
    await expect(page.getByText('Ports drawn in the viewer (1)')).toBeVisible()
    await expect(page.getByLabel('Port name')).toHaveValue('Port1')
    await expect(rows().first()).toContainText('lumped · drawn')
    await expect(page.getByLabel('Port1 width', { exact: true })).toHaveValue('10')
    // Renormalized to 50 ohm and de-embedded by default.
    await expect(page.getByLabel('Renormalize Port1')).toBeChecked()
    await expect(page.getByLabel('Port1 impedance')).toHaveValue('50')
    await expect(page.getByLabel('De-embed Port1')).toBeChecked()

    const [port] = await backendPorts()
    expect(port).toMatchObject({ id: 'p1', name: 'Port1', kind: 'lumped', method: 'line', width_um: 10, impedance_ohm: 50 })
    expect(port.a[0]).toBeCloseTo(0, 1) // (clicks may snap to nearby vertices/edges)
    expect(port.a[1]).toBeCloseTo(0.06, 1)
    expect(port.b[1]).toBeCloseTo(0.45, 1)
    expect(port.error).toBeNull()
    // The viewer draws the port rectangle and its integration-line arrow.
    await expect(viewer(page).locator('.layer-ports .port-lumped polygon')).toHaveCount(2) // footprint + arrow head
  })

  test('new ports get the next free id and name', async () => {
    await drawLumpedLine()
    await clickWorld(page, 0.1, 0.06)
    await clickWorld(page, 0.1, 0.45)
    await expect(rows()).toHaveCount(2)
    const ports = await backendPorts()
    expect(ports.map((p) => [p.id, p.name])).toEqual([['p1', 'Port1'], ['p2', 'Port2']])
  })

  test('lumped port: editing width, impedance, renormalize and de-embed is saved by the backend', async () => {
    await drawLumpedLine()
    const width = page.getByLabel('Port1 width', { exact: true })
    await width.fill('25')
    await width.press('Enter')
    await expect.poll(async () => (await backendPorts())[0].width_um).toBe(25)

    const imp = page.getByLabel('Port1 impedance')
    await imp.fill('75')
    await imp.press('Enter')
    await expect.poll(async () => (await backendPorts())[0].impedance_ohm).toBe(75)

    await page.getByLabel('Renormalize Port1').click() // (a controlled box: it flips once the backend answers)
    await expect.poll(async () => (await backendPorts())[0].renormalize).toBe(false)
    await expect(page.getByLabel('Port1 impedance')).toBeDisabled() // only meaningful while renormalizing

    await page.getByLabel('De-embed Port1').click() // (a controlled box: it flips once the backend answers)
    await expect.poll(async () => (await backendPorts())[0].deembed).toBe(false)
  })

  test('an invalid number (zero width) is not sent: the field snaps back to the saved value', async () => {
    await drawLumpedLine()
    const width = page.getByLabel('Port1 width', { exact: true })
    await width.fill('0')
    await width.press('Enter')
    await expect(width).toHaveValue('10')
    expect((await backendPorts())[0].width_um).toBe(10)
  })

  test('renaming a port to another port\'s name is rejected by the backend with its message', async () => {
    await drawLumpedLine()
    await clickWorld(page, 0.1, 0.06)
    await clickWorld(page, 0.1, 0.45)
    await expect(rows()).toHaveCount(2)
    const second = page.getByLabel('Port name').nth(1)
    await second.fill('Port1')
    await second.press('Enter')
    await expect(portsSection()).toContainText("Two ports are named 'Port1'")
    expect((await backendPorts()).map((p) => p.name)).toEqual(['Port1', 'Port2'])
  })

  test('renaming a port works and is kept by the backend', async () => {
    await drawLumpedLine()
    const name = page.getByLabel('Port name')
    await name.fill('Drive')
    await name.press('Enter')
    await expect.poll(async () => (await backendPorts())[0].name).toBe('Drive')
    await expect(page.getByLabel('Drive width', { exact: true })).toBeVisible()
  })

  test('the delete button removes the port', async () => {
    await drawLumpedLine()
    await page.getByRole('button', { name: 'Delete Port1' }).click()
    await expect(rows()).toHaveCount(0)
    expect(await backendPorts()).toEqual([])
    await expect(viewer(page).locator('.layer-ports')).toHaveCount(0)
  })

  test('lumped port from an edge: clicking the pad\'s top edge proposes a port reaching the ground plane', async () => {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Lumped port from a metal edge')
    // Hovering an edge highlights it and the status line says what a click does.
    const p = await worldToScreen(page, 0, 0.105)
    await page.mouse.move(p.x, p.y)
    await expect(viewerHint(page)).toContainText('click to extend a lumped port from it to ground')
    await page.mouse.click(p.x, p.y)
    await expect(rows()).toHaveCount(1)
    await expect(rows().first()).toContainText('lumped · from edge')
    // The pad's top edge is at y = 105 um, the pocket (and ground) starts at 325 um.
    await expect(page.getByLabel('Port1 length')).toHaveValue('220')
    const [port] = await backendPorts()
    expect(port).toMatchObject({ kind: 'lumped', method: 'edge', length_um: 220 })
    expect(port.normal[1]).toBeCloseTo(1, 6) // out of the metal, towards +y
    expect(port.error).toBeNull()
    // The length can be edited (the backend re-derives the footprint).
    const len = page.getByLabel('Port1 length')
    await len.fill('100')
    await len.press('Enter')
    await expect.poll(async () => (await backendPorts())[0].length_um).toBe(100)
  })

  test('lumped port from an edge that faces no ground is rejected with the backend message', async () => {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Lumped port from a metal edge')
    await zoomInAt(page, -1, 0)
    await clickWorld(page, -1, 0) // the CPW end sits on the chip boundary: nothing but the chip edge beyond it
    await expect(portsSection()).toContainText('No ground plane within 1000 um of that edge')
    await expect(rows()).toHaveCount(0)
    expect(await backendPorts()).toEqual([])
  })

  test('wave port on the CPW end at the chip edge is sized from the CPW and gets an automatic integration line', async () => {
    await placeWavePort()
    await expect(rows().first()).toContainText('wave')
    // 8 x the CPW span (10 um trace + 2 x 6 um gap = 22 um) = 176 um.
    await expect(page.getByLabel('Port1 width', { exact: true })).toHaveValue('176')
    await expect(page.getByLabel('Port1 height')).toHaveValue('176')
    await expect(rows().first()).toContainText('auto (right gap)')
    // Ports have no mesh controls in the row (see simulate-finemesh-ports.spec.js).
    await expect(page.getByLabel('Port1 mesh length')).toHaveCount(0)
    await expect(page.getByLabel('Port1: mesh only around the CPW')).toHaveCount(0)
    await expect(portsSection()).toContainText('keep the Model tab')
    const [port] = await backendPorts()
    expect(port).toMatchObject({ kind: 'wave', width_um: 176, height_um: 176, trace_um: 10, gap_um: 6 })
    expect(port.center[0]).toBeCloseTo(-1, 6)
    expect(port.normal[0]).toBeCloseTo(1, 6) // stands on the chip's left face, looking into the chip
    expect(port.error).toBeNull()
  })

  test('wave port on the bare chip outline (no CPW there) is 200 x 200 um with no integration line', async () => {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Wave port')
    await clickWorld(page, -1, 0.5)
    await expect(rows()).toHaveCount(1)
    await expect(page.getByLabel('Port1 width', { exact: true })).toHaveValue('200')
    await expect(page.getByLabel('Port1 height')).toHaveValue('200')
    await expect(rows().first()).toContainText('none') // "No CPW found under the port - draw the line"
    const [port] = await backendPorts()
    expect(port.line).toBeNull()
  })

  test('wave port: the de-embed distance is editable (negative allowed)', async () => {
    await placeWavePort()
    const dist = page.getByLabel('Port1 de-embed distance')
    await dist.fill('-15')
    await dist.press('Enter')
    await expect.poll(async () => (await backendPorts())[0].deembed_um).toBe(-15) // negative allowed (HFSS sign)
  })

  test('wave port: drawing an integration line along the edge replaces the automatic one; "auto" restores it', async () => {
    await placeWavePort()
    await page.getByRole('button', { name: /^Draw$/ }).click()
    await expect(page.getByRole('button', { name: 'Drawing…' })).toHaveAttribute('aria-pressed', 'true')
    await expect(portsSection()).toContainText('Click the two ends of the integration line')
    // Along the port edge (x = -1): from the trace edge (y = 5 um) to the ground edge (y = 11 um).
    await clickWorld(page, -1, 0.005)
    await clickWorld(page, -1, 0.011)
    await expect(rows().first()).toContainText('drawn')
    let [port] = await backendPorts()
    expect(port.line_user).toHaveLength(2)
    expect(port.error).toBeNull()
    // The tool goes back to the plain wave tool.
    await expect(page.getByRole('button', { name: 'Wave port', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'auto', exact: true }).click()
    await expect(rows().first()).toContainText('auto (right gap)')
    ;[port] = await backendPorts()
    expect(port.line_user).toBeNull()
  })

  test('wave port: an integration line drawn ACROSS the chip edge is flagged by the backend', async () => {
    await placeWavePort()
    await page.getByRole('button', { name: /^Draw$/ }).click()
    await clickWorld(page, -1, 0.002)
    await clickWorld(page, -0.99, 0.002) // perpendicular to the edge (10 um into the chip)
    await expect(portsSection()).toContainText('The integration line runs across the chip edge')
    const [port] = await backendPorts()
    expect(port.error).toContain('runs across the chip edge')
    await expect(page.locator('.ports-table tr.port-bad')).toHaveCount(1)
  })

  test('Esc while drawing the integration line stops drawing and keeps the port unchanged', async () => {
    await placeWavePort()
    const draw = page.getByRole('button', { name: /^Draw$/ })
    await draw.click()
    await expect(page.getByRole('button', { name: 'Drawing…' })).toBeVisible()
    await pressEscape(page)
    await expect(page.getByRole('button', { name: /^Draw$/ })).toBeVisible()
    await expect(rows().first()).toContainText('auto (right gap)')
    await expect(page.getByRole('button', { name: 'Wave port', exact: true })).toHaveAttribute('aria-pressed', 'true')
  })

  test('Esc while redrawing the line of a lumped port keeps the Lumped port tool', async () => {
    await drawLumpedLine()
    await page.getByRole('button', { name: /^Draw$/ }).click()
    await expect(page.getByRole('button', { name: 'Drawing…' })).toBeVisible()
    await pressEscape(page)
    await expect(page.getByRole('button', { name: /^Draw$/ })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Lumped port', exact: true })).toHaveAttribute('aria-pressed', 'true')
  })

  test('hovering a port row highlights it in the viewer; clicking the row keeps it highlighted (again: lets go)', async () => {
    await drawLumpedLine()
    const row = rows().first()
    await row.hover()
    await expect(viewer(page).locator('.layer-ports .port.highlight')).toHaveCount(1)
    await page.mouse.move(5, 5)
    await expect(viewer(page).locator('.layer-ports .port.highlight')).toHaveCount(0)
    await row.locator('td').nth(1).click() // the Type cell: not an input
    await expect(row).toHaveClass(/selected/)
    await page.mouse.move(5, 5)
    await expect(viewer(page).locator('.layer-ports .port.highlight')).toHaveCount(1)
    await row.locator('td').nth(1).click()
    await expect(row).not.toHaveClass(/selected/)
  })

  test('ports are validated against the simulated region: a wave port off the region edge and a lumped port outside it get errors', async () => {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Wave port')
    await clickWorld(page, -1, 0.5) // bare chip outline
    await pickTool(page, 'Lumped port')
    await clickWorld(page, 0, 0.06)
    await clickWorld(page, 0, 0.45)
    await expect(rows()).toHaveCount(2)
    // Simulate only Q1 (its bounding box): the chip edge is no longer the model boundary.
    const res = await page.request.post('/api/design/region', { data: { region: { method: 'objects', components: ['Q1'] } } })
    expect(res.ok()).toBeTruthy()
    await page.reload()
    await pickTool(page, 'Ports')
    await expect(portsSection()).toContainText('Not on the edge of the chip region')
    await expect(portsSection()).toContainText('Outside the simulated region')
    await expect(page.locator('.ports-table tr.port-bad')).toHaveCount(2)
  })

  test('ports survive a page reload and the toolbar Reload (script re-run)', async () => {
    await drawLumpedLine()
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await pickTool(page, 'Ports')
    await expect(rows()).toHaveCount(1)
    await page.getByRole('button', { name: 'Reload' }).click()
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('loaded in', { timeout: 120_000 })
    await pickTool(page, 'Ports')
    await expect(rows()).toHaveCount(1)
    await expect(page.getByLabel('Port name')).toHaveValue('Port1')
  })
})
