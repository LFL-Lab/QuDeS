// Simulate page: INTEGRATION LINES of LUMPED ports (the P tool).
//
// HOW IT WORKS
//  * Every lumped port has an integration line (the arrow in the viewer, the
//    current direction in HFSS). By default it runs from the BODY (the signal
//    metal, here Q1's top pad) TOWARD the ground plane:
//      - port "from a metal edge": from the middle of the edge out to ground;
//      - drawn port ("Lumped port", two clicks): the drawn a -> b, turned round
//        if it was drawn from ground to metal.
//    The Ports table's "Integration line" column says 'auto (body -> ground)'.
//  * "Flip" (swap-arrows button) reverses the default line. "Draw" lets the
//    user draw the line instead (two clicks, both ends ON the port's sheet);
//    the column then says 'drawn' and an "auto" link goes back to the default.
//    A drawn line with an end outside the sheet gives the row an error.
//  * The backend returns the line as built in `line` (what HFSS gets).
//
// The fixture design (fixtures/e2e_design.py): Q1's top pad has its top edge at
// y = 0.105 mm facing ground (ground starts at y = 0.325 mm).
import { expect, test } from '@playwright/test'
import {
  backendState, clickWorld, openSharedPage, pickTool, resetSetup, viewer, worldToScreen,
} from './setup-helpers.js'

test.describe.serial('lumped port integration lines', () => {
  test.describe.configure({ timeout: 90_000 })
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
  const firstLine = async () => (await backendPorts())[0].line

  async function edgePort() {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Lumped port from a metal edge')
    const p = await worldToScreen(page, 0, 0.105)
    await page.mouse.click(p.x, p.y)
    await expect(rows()).toHaveCount(1)
  }

  async function drawnPort(fromY, toY) {
    await pickTool(page, 'Ports')
    await pickTool(page, 'Lumped port')
    await clickWorld(page, 0, fromY)
    await clickWorld(page, 0, toY)
    await expect(rows()).toHaveCount(1)
  }

  test('edge port: the default line runs from the pad edge up to ground; Flip reverses it and back', async () => {
    await edgePort()
    await expect(rows().first()).toContainText('auto (body -> ground)')
    let [[x0, y0], [x1, y1]] = await firstLine()
    expect(y0).toBeCloseTo(0.105, 4)
    expect(y1).toBeCloseTo(0.325, 4)
    expect(x1).toBeCloseTo(x0, 6)
    const flip = page.getByRole('button', { name: 'Flip the integration line of Port1' })
    await flip.click()
    await expect(flip).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => (await backendPorts())[0].line_flip).toBe(true)
    ;[[x0, y0], [x1, y1]] = await firstLine()
    expect(y0).toBeCloseTo(0.325, 4)
    expect(y1).toBeCloseTo(0.105, 4)
    await flip.click()
    await expect.poll(async () => (await backendPorts())[0].line_flip).toBe(false)
    expect((await firstLine())[0][1]).toBeCloseTo(0.105, 4)
  })

  test('drawn port: a line clicked from ground down to the pad is turned round to start on the pad', async () => {
    await drawnPort(0.45, 0.06)
    const [[, y0], [, y1]] = await firstLine()
    expect(y0).toBeCloseTo(0.06, 3)
    expect(y1).toBeCloseTo(0.45, 3)
  })

  test('drawn port: a line clicked from the pad up to ground keeps its direction', async () => {
    await drawnPort(0.06, 0.45)
    const [[, y0], [, y1]] = await firstLine()
    expect(y0).toBeCloseTo(0.06, 3)
    expect(y1).toBeCloseTo(0.45, 3)
  })

  test('Draw on an edge port: a line on its sheet replaces the default ("drawn"), "auto" goes back', async () => {
    await edgePort()
    await rows().first().getByRole('button', { name: /^Draw$/ }).click()
    await expect(page.getByRole('button', { name: 'Drawing…' })).toHaveAttribute('aria-pressed', 'true')
    await clickWorld(page, 0, 0.2)
    await clickWorld(page, 0, 0.15)
    await expect(rows().first()).toContainText('drawn')
    const [port] = await backendPorts()
    expect(port.error).toBeNull()
    expect(port.line_user[0][1]).toBeCloseTo(0.2, 3)
    expect(port.line[0][1]).toBeCloseTo(0.2, 3) // as drawn: top -> bottom
    expect(port.line[1][1]).toBeCloseTo(0.15, 3)
    await expect(viewer(page).locator('.layer-ports .port-intline')).not.toHaveClass(/auto/)
    await rows().first().getByRole('button', { name: 'auto', exact: true }).click()
    await expect(rows().first()).toContainText('auto (body -> ground)')
    expect((await backendPorts())[0].line_user).toBeNull()
    await expect(viewer(page).locator('.layer-ports .port-intline')).toHaveClass(/auto/)
  })

  test('a drawn line reaching past the port sheet gives the row an error, not a failed save', async () => {
    await edgePort()
    await rows().first().getByRole('button', { name: /^Draw$/ }).click()
    await clickWorld(page, 0, 0.2)
    await clickWorld(page, 0, 0.45) // the sheet ends at ground, y = 0.325
    await expect(page.locator('.port-error-row')).toContainText('outside the port sheet')
    expect((await backendPorts())[0].error).toContain('outside the port sheet')
  })
})
