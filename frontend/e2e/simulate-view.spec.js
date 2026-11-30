// Simulate page: the viewer's navigation, display options, measure and cut
// tools, and what survives leaving the page.
//
// How it works (UI):
//  - Navigation: mouse wheel zooms around the cursor, dragging on the drawing
//    pans (a drag never selects anything), the toolbar buttons "Zoom in" /
//    "Zoom out" zoom around the center by a factor 1.5, "Fit design" (or a
//    double-click on the drawing in select mode) shows the whole design. A
//    scale bar and the cursor position ("x ... y ..." in the design units,
//    y up) are shown under the drawing.
//  - Display panel (right): check boxes Ground plane, Metal, Cutout outlines,
//    Junctions, Helpers and Chip outline (defaults: all on except Cutout
//    outlines and Helpers). A design with more than one layer also gets one
//    "Layer N" check box per layer. The choices are remembered in the browser
//    (localStorage 'ansysSim.designViewer.v1'), also across page reloads.
//  - Measure tool (key M): click two points to get a ruler with its length and
//    dx / dy. Points snap to corners (square marker), edge midpoints
//    (triangle) and edges (diamond) within 8 px unless the magnet button
//    "Snap to vertices and edges" is off; holding Shift makes the ruler
//    horizontal / vertical. "Clear rulers" removes them. Esc or a right click
//    cancels a half-placed ruler first; Esc again clears the selection.
//  - Cut tool (key C, "Cut chip"): the first click of a cut line, then a second
//    one; the line always runs horizontally or vertically across the whole
//    chip (the direction with the larger movement). Cuts are listed in the
//    Simulation region panel where they can be removed. (Applying a region is
//    covered elsewhere.)
//  - The loaded design, the selection, the tool and the display options are
//    kept in a module-level singleton (designState): going to another page and
//    back keeps them. A full page reload keeps only the display options (and
//    fetches the design again from the backend).
//
// Fixture: e2e_layers.py (Q1 at x=-0.5 mm on layer 1, Q2 at x=+0.5 mm on
// layer 2, strap on layer 1, wire2 on layer 2).
//
// !! Run only against the isolated instance (see helpers.js).
import { expect, test } from '@playwright/test'
import {
  LAYERS_SCRIPT, clickShape, clickWorld, componentItem, coords, copyFixture, importAndWait, inspector,
  newViewerPage, selectedCount, shapeIds, shapesPanel, viewBox, viewer, worldToScreen,
} from './viewer-helpers.js'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let page
let ids

test.beforeAll(async ({ browser }) => {
  page = await newViewerPage(browser)
  await page.goto('/simulate')
  await importAndWait(page, copyFixture(LAYERS_SCRIPT), 4)
  ids = await shapeIds(page)
})
test.afterAll(async () => {
  await page.context().close().catch(() => {})
})
// Every test starts with the tool = Object select, nothing selected, whole design in view.
test.beforeEach(async () => {
  await page.getByRole('searchbox').fill('')
  await page.getByRole('button', { name: 'Fit design' }).click()
  await page.keyboard.press('1')
  await page.keyboard.press('Escape')
  await page.mouse.move(2, 2)
})

const layer = (cls) => page.locator(`svg.design-svg .${cls}`)
const check = (name) => page.getByRole('checkbox', { name, exact: true })
const snapBtn = () => page.getByRole('button', { name: 'Snap to vertices and edges' })
const rulerLabels = () => page.locator('.ruler-label:not(.preview)')
async function pointerAt(x, y) {
  const p = await worldToScreen(page, x, y)
  await page.mouse.move(p.x, p.y)
  return p
}
const width = async () => (await viewBox(page))[2]
// The browser reports the pointer on its own pixel grid, so the readout can differ from the asked point by up to one
// screen pixel (in design units). Checks the format and that both values lie within that pixel.
async function readoutNear(x, y) {
  await pointerAt(x, y)
  const pixelUm = ((await width()) / (await viewer(page).boundingBox()).width) * 1000
  await expect(coords(page)).toHaveText(/^x -?\d+\.\d+ µm\s+y -?\d+\.\d+ µm$/)
  const [shownX, shownY] = (await coords(page).innerText()).match(/-?\d+\.\d+/g).map(Number)
  expect(Math.abs(shownX - x * 1000)).toBeLessThanOrEqual(pixelUm)
  expect(Math.abs(shownY - y * 1000)).toBeLessThanOrEqual(pixelUm)
}
// The same pixel limit for a ruler label: each expected length (µm) appears in it to within one screen pixel, plus
// the label's 0.1 µm rounding.
async function labelNear(locator, lengthsUm) {
  const pixelUm = ((await width()) / (await viewer(page).boundingBox()).width) * 1000
  await expect(locator).toContainText('µm')
  const shown = ((await locator.innerText()).match(/-?\d+(\.\d+)?/g) ?? []).map(Number)
  for (const want of lengthsUm) {
    expect(Math.min(...shown.map((v) => Math.abs(v - want))), `${want} µm in "${shown.join(' ')}"`).toBeLessThanOrEqual(pixelUm + 0.1)
  }
}
// A cut listed as "<kind> = <value> µm" (e.g. "Horizontal at y = 700 µm"), its value within one pixel of `wantUm`.
async function cutListedNear(panel, kind, wantUm) {
  const pixelUm = ((await width()) / (await viewer(page).boundingBox()).width) * 1000
  const pattern = new RegExp(`${kind} = (-?\\d+(?:\\.\\d+)?) µm`)
  await expect(panel).toContainText(pattern)
  const values = [...(await panel.innerText()).matchAll(new RegExp(pattern, 'g'))].map((m) => Number(m[1]))
  expect(Math.min(...values.map((v) => Math.abs(v - wantUm))), `${kind} = ${wantUm} µm in ${values.join(', ')}`).toBeLessThanOrEqual(pixelUm + 0.1)
}

test.describe('zoom, pan and fit', () => {
  test('Zoom in / Zoom out change the visible area by a factor 1.5 around the center; Fit design restores the full view', async () => {
    const [x0, y0, w0, h0] = await viewBox(page)
    await page.getByRole('button', { name: 'Zoom in' }).click()
    const [x1, y1, w1, h1] = await viewBox(page)
    expect(w1).toBeCloseTo(w0 / 1.5, 3)
    expect(h1).toBeCloseTo(h0 / 1.5, 3)
    expect(x1 + w1 / 2).toBeCloseTo(x0 + w0 / 2, 3) // same center
    expect(y1 + h1 / 2).toBeCloseTo(y0 + h0 / 2, 3)
    await page.getByRole('button', { name: 'Zoom out' }).click()
    await page.getByRole('button', { name: 'Zoom out' }).click()
    expect(await width()).toBeCloseTo(w0 * 1.5, 3)
    await page.getByRole('button', { name: 'Fit design' }).click()
    const fit = await viewBox(page)
    expect(fit[2]).toBeCloseTo(w0, 3)
    expect(fit[0]).toBeCloseTo(x0, 3)
  })

  test('the mouse wheel zooms in (scroll up) and out (scroll down) around the cursor', async () => {
    const w0 = await width()
    const p = await pointerAt(-0.5, 0.06)
    const world0 = await viewBox(page)
    await page.mouse.wheel(0, -400)
    await expect.poll(width).toBeLessThan(w0 * 0.7)
    // The design point under the cursor stays under the cursor.
    const after = await worldToScreen(page, -0.5, 0.06)
    expect(Math.abs(after.x - p.x)).toBeLessThan(3)
    expect(Math.abs(after.y - p.y)).toBeLessThan(3)
    expect(world0[2]).toBeGreaterThan(await width())
    const zoomed = await width()
    await page.mouse.wheel(0, 400)
    await expect.poll(width).toBeGreaterThan(zoomed * 1.2)
  })

  test('dragging pans the view and does not select anything, even when it starts on a component', async () => {
    const [x0, y0, w0] = await viewBox(page)
    const from = await worldToScreen(page, -0.5, 0.06) // on Q1's pad
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + 60, from.y + 30, { steps: 6 })
    await page.mouse.up()
    const [x1, y1, w1] = await viewBox(page)
    expect(w1).toBeCloseTo(w0, 6) // panning does not zoom
    expect(x1).toBeLessThan(x0) // dragged right = the view moved left
    expect(y1).toBeLessThan(y0)
    await expect(page.locator('.component-item.selected')).toHaveCount(0)
    await expect(inspector(page)).toHaveCount(0)
  })

  test('double-clicking the drawing (select mode) fits the design', async () => {
    await page.getByRole('button', { name: 'Zoom in' }).click()
    await page.getByRole('button', { name: 'Zoom in' }).click()
    const zoomed = await width()
    const p = await worldToScreen(page, 0, 0.2)
    await page.mouse.dblclick(p.x, p.y)
    await expect.poll(width).toBeGreaterThan(zoomed * 2)
  })

  test('the cursor readout shows design coordinates in µm (y up); the scale bar is shown', async () => {
    await readoutNear(0.5, 0.25)
    await readoutNear(-0.25, -0.75)
    const bar = page.getByLabel('Scale bar')
    await expect(bar).toBeVisible()
    const before = await bar.innerText()
    await page.getByRole('button', { name: 'Zoom in' }).click()
    await page.getByRole('button', { name: 'Zoom in' }).click()
    await page.getByRole('button', { name: 'Zoom in' }).click()
    expect(await bar.innerText()).not.toBe(before) // the bar re-scales with the zoom
  })
})

test.describe('display options', () => {
  test('defaults: Ground plane, Metal, Junctions and Chip outline on; Cutout outlines and Helpers off', async () => {
    for (const on of ['Ground plane', 'Metal', 'Junctions', 'Chip outline']) await expect(check(on)).toBeChecked()
    for (const off of ['Cutout outlines', 'Helpers']) await expect(check(off)).not.toBeChecked()
    await expect(layer('layer-ground')).toHaveCount(1)
    await expect(layer('layer-metal')).toHaveCount(1)
    await expect(layer('layer-chips')).toHaveCount(1)
    await expect(layer('layer-helpers')).toHaveCount(0)
    await expect(layer('layer-cutouts')).toHaveClass(/hit-only/) // present for clicking, not drawn
  })

  test('each check box shows / hides its part of the drawing', async () => {
    for (const [label, cls] of [['Ground plane', 'layer-ground'], ['Metal', 'layer-metal'], ['Junctions', 'layer-junctions'], ['Chip outline', 'layer-chips']]) {
      await check(label).uncheck()
      await expect(layer(cls)).toHaveCount(0)
      await check(label).check()
      await expect(layer(cls)).toHaveCount(1)
    }
    await check('Cutout outlines').check()
    await expect(layer('layer-cutouts')).not.toHaveClass(/hit-only/)
    await check('Cutout outlines').uncheck()
    await expect(layer('layer-cutouts')).toHaveClass(/hit-only/)
    await check('Helpers').check()
    await expect(layer('layer-helpers')).toHaveCount(1)
    await check('Helpers').uncheck()
    await expect(layer('layer-helpers')).toHaveCount(0)
  })

  test('a design with two layers has one "Layer N" check box each; unchecking a layer hides its metal and ground', async () => {
    await expect(check('Layer 1')).toBeChecked()
    await expect(check('Layer 2')).toBeChecked()
    const q1 = `svg.design-svg .layer-metal [data-shape="${ids['Q1.pad_top']}"]`
    const q2 = `svg.design-svg .layer-metal [data-shape="${ids['Q2.pad_top']}"]`
    const groundPaths = page.locator('svg.design-svg .layer-ground path')
    const before = await groundPaths.count()
    await check('Layer 2').uncheck()
    await expect(page.locator(q2)).toHaveCount(0)
    await expect(page.locator(q1)).toHaveCount(1)
    expect(await groundPaths.count()).toBeLessThan(before) // layer 2's ground plane is gone too
    await check('Layer 2').check()
    await expect(page.locator(q2)).toHaveCount(1)
    await check('Layer 1').uncheck()
    await expect(page.locator(q1)).toHaveCount(0)
    await expect(page.locator(q2)).toHaveCount(1)
    await check('Layer 1').check()
    await expect(page.locator(q1)).toHaveCount(1)
  })

  test('the choices are remembered in the browser: they survive a full page reload', async () => {
    await check('Metal').uncheck()
    await check('Cutout outlines').check()
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('ansysSim.designViewer.v1')).visibility)
    expect(stored.metal).toBe(false)
    expect(stored.cutouts).toBe(true)
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(check('Metal')).not.toBeChecked()
    await expect(check('Cutout outlines')).toBeChecked()
    await expect(layer('layer-metal')).toHaveCount(0)
    await check('Metal').check()
    await check('Cutout outlines').uncheck()
  })
})

test.describe('measure tool', () => {
  test('key M selects Measure; the footer explains it and the rulers can be cleared only when there are some', async () => {
    await page.keyboard.press('m')
    await expect(page.getByRole('button', { name: /^Measure/ })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-measure/)
    await expect(page.getByRole('button', { name: 'Clear rulers' })).toBeDisabled()
    await expect(snapBtn()).toHaveAttribute('aria-pressed', 'true') // snapping is on by default
    await page.mouse.move(2, 2)
    await expect(coords(page)).toContainText('Click two points to measure')
  })

  test('two clicks make a ruler labeled with its length, dx and dy (snapping off)', async () => {
    await page.keyboard.press('m')
    await snapBtn().click()
    await expect(snapBtn()).toHaveAttribute('aria-pressed', 'false')
    await clickWorld(page, -0.9, -0.9)
    await pointerAt(-0.6, -0.5)
    await labelNear(page.locator('.ruler-label.preview'), [500]) // live preview while placing the 2nd point
    await page.mouse.click((await worldToScreen(page, -0.6, -0.5)).x, (await worldToScreen(page, -0.6, -0.5)).y)
    await expect(rulerLabels()).toHaveCount(1)
    await labelNear(rulerLabels().first(), [500, 300, 400]) // length, dx, dy
    await expect(page.locator('svg.design-svg .layer-rulers .ruler')).toHaveCount(1)
    await page.getByRole('button', { name: 'Clear rulers' }).click()
    await expect(rulerLabels()).toHaveCount(0)
    await expect(page.locator('svg.design-svg .layer-rulers')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Clear rulers' })).toBeDisabled()
    await snapBtn().click()
    await expect(snapBtn()).toHaveAttribute('aria-pressed', 'true')
  })

  test('holding Shift makes the ruler horizontal or vertical', async () => {
    await page.keyboard.press('m')
    await snapBtn().click() // off
    await clickWorld(page, -0.9, -0.9)
    const end = await worldToScreen(page, -0.5, -0.85)
    await page.mouse.move(end.x, end.y)
    await page.keyboard.down('Shift')
    await page.mouse.move(end.x + 1, end.y)
    await page.mouse.click(end.x + 1, end.y)
    await page.keyboard.up('Shift')
    const label = rulerLabels().first()
    await expect(label).toBeVisible()
    await expect(label).not.toContainText('dx') // only a horizontal component is left
    await page.getByRole('button', { name: 'Clear rulers' }).click()
    await snapBtn().click() // on
  })

  test('with snapping on, the cursor snaps to a corner of the metal and says so', async () => {
    await page.keyboard.press('m')
    // Q1's top pad: corner at (-727.5 um, 105 um). Aim a few pixels off.
    const c = await worldToScreen(page, -0.7275, 0.105)
    await page.mouse.move(c.x + 3, c.y - 3)
    await expect(coords(page)).toContainText('(corner)')
    await expect(coords(page)).toContainText('x -727.50 µm')
    await expect(coords(page)).toContainText('y 105.00 µm')
    await expect(page.locator('svg.design-svg .measure-cursor.snapped-corner')).toHaveCount(1)
    // Far from anything nothing snaps.
    await pointerAt(-0.9, -0.85)
    await expect(coords(page)).not.toContainText('(corner)')
  })

  test('Esc cancels a half-placed ruler first; a second Esc clears the selection', async () => {
    await componentItem(page, 'Q1').click()
    await page.keyboard.press('m')
    await snapBtn().click()
    await clickWorld(page, -0.9, -0.9)
    await pointerAt(-0.7, -0.8)
    await expect(page.locator('.ruler-label.preview')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(page.locator('.ruler-label.preview')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Clear rulers' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await page.keyboard.press('1')
    await expect(componentItem(page, 'Q1')).not.toHaveClass(/\bselected\b/)
    await page.keyboard.press('m')
    await snapBtn().click()
  })

  test('a right click cancels a half-placed ruler', async () => {
    await page.keyboard.press('m')
    await snapBtn().click() // off
    await clickWorld(page, -0.9, -0.9)
    const p = await pointerAt(-0.7, -0.8)
    await expect(page.locator('.ruler-label.preview')).toHaveCount(1)
    await page.mouse.click(p.x, p.y, { button: 'right' })
    await expect(page.locator('.ruler-label.preview')).toHaveCount(0)
    await snapBtn().click() // on
  })

  test('measuring does not select anything: clicking a component in Measure mode only places ruler points', async () => {
    await page.keyboard.press('m')
    await snapBtn().click() // off
    await clickWorld(page, -0.5, 0.06) // on Q1's pad
    await page.mouse.move(2, 2)
    await page.keyboard.press('Escape')
    await expect(page.locator('.component-item.selected')).toHaveCount(0)
    await snapBtn().click() // on
  })
})

test.describe('cut tool', () => {
  const cutsPanel = () => page.locator('.design-panel')

  test('key C selects "Cut chip"; the footer explains it', async () => {
    await page.keyboard.press('c')
    await expect(page.getByRole('button', { name: 'Cut chip' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-cut/)
    await page.mouse.move(2, 2)
    await expect(coords(page)).toContainText('Click two points to draw a cut line across the chip')
  })

  test('two clicks draw a cut across the whole chip, always horizontal or vertical (the larger movement wins); it is listed and removable', async () => {
    await page.keyboard.press('c')
    await expect(page.locator('svg.design-svg .layer-cuts')).toHaveCount(0)
    // mostly horizontal movement -> a horizontal cut at the first click's y
    await clickWorld(page, -0.8, 0.7)
    await pointerAt(-0.3, 0.72)
    await expect(page.locator('svg.design-svg .layer-cuts line.preview')).toHaveCount(1) // preview of the full-chip line
    await clickWorld(page, -0.3, 0.72)
    await expect(page.locator('svg.design-svg .layer-cuts line:not(.preview)')).toHaveCount(1)
    await cutListedNear(cutsPanel(), 'Horizontal at y', 700)
    // mostly vertical movement -> a vertical cut at the first click's x
    await clickWorld(page, 0.1, -0.8)
    await clickWorld(page, 0.12, -0.2)
    await expect(page.locator('svg.design-svg .layer-cuts line:not(.preview)')).toHaveCount(2)
    await cutListedNear(cutsPanel(), 'Vertical at x', 100)
    // remove them again
    await cutsPanel().getByRole('button', { name: 'Remove cut' }).first().click()
    await expect(page.locator('svg.design-svg .layer-cuts line:not(.preview)')).toHaveCount(1)
    await cutsPanel().getByRole('button', { name: 'Remove cut' }).first().click()
    await expect(page.locator('svg.design-svg .layer-cuts line')).toHaveCount(0)
  })

  test('Esc cancels a half-drawn cut line', async () => {
    await page.keyboard.press('c')
    await clickWorld(page, -0.8, 0.7)
    await pointerAt(-0.3, 0.7)
    await expect(page.locator('svg.design-svg .layer-cuts line.preview')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(page.locator('svg.design-svg .layer-cuts')).toHaveCount(0)
    // and nothing was added when clicking the second point afterwards
    await clickWorld(page, -0.3, 0.7)
    await expect(page.locator('svg.design-svg .layer-cuts line:not(.preview)')).toHaveCount(0)
    await page.keyboard.press('Escape')
  })
})

test.describe('state kept when leaving the Simulate page', () => {
  test('going Home and back keeps the design, the tool, the selected shapes and the display options (no reload of the script)', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q2.pad_top'])
    await expect(selectedCount(page)).toHaveText('(1)')
    await check('Ground plane').uncheck()
    let loads = 0
    await page.route('**/api/design/load', (route) => {
      loads += 1
      return route.continue()
    })
    const nav = page.getByRole('navigation', { name: 'Main navigation' })
    await nav.getByRole('link', { name: 'Home' }).click()
    await expect(page.getByRole('heading', { name: 'QuDeS', level: 1 })).toBeVisible()
    await nav.getByRole('link', { name: 'Simulate' }).click()
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('4 components')
    await expect(page.locator('.script-path')).toHaveText('e2e_layers.py')
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-metal/)
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).getByTitle('Q2 · pad_top')).toBeVisible()
    await expect(check('Ground plane')).not.toBeChecked()
    await expect(layer('layer-ground')).toHaveCount(0)
    expect(loads).toBe(0)
    await page.unroute('**/api/design/load')
    await check('Ground plane').check()
  })

  test('the selected component and its inspector are kept too (Object mode)', async () => {
    await page.keyboard.press('Escape')
    await page.keyboard.press('1')
    await componentItem(page, 'Q2').click()
    await expect(inspector(page).getByRole('heading', { name: 'Q2' })).toBeVisible()
    const nav = page.getByRole('navigation', { name: 'Main navigation' })
    await nav.getByRole('link', { name: 'Home' }).click()
    await nav.getByRole('link', { name: 'Simulate' }).click()
    await expect(componentItem(page, 'Q2')).toHaveClass(/\bselected\b/)
    await expect(inspector(page).getByRole('heading', { name: 'Q2' })).toBeVisible()
    await page.keyboard.press('Escape')
  })

  test('a full page reload re-fetches the design from the backend and starts with the tool and selection reset', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q2.pad_top'])
    await expect(selectedCount(page)).toHaveText('(1)')
    await page.reload()
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('4 components')
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-component/)
    await expect(shapesPanel(page)).toHaveCount(0)
    await expect(page.locator('.component-item.selected')).toHaveCount(0)
  })
})
