// Simulate page: selecting things in the viewer and in the side panel.
//
// How it works (UI):
//  - The viewer has a tool bar ("Viewer tools"). The first tool is Select, a
//    split button whose caret opens a menu "Object / Metal / Gap / Port" (what a
//    click picks up). Keyboard shortcuts: 1 = Object, 2 = Metal, 3 = Gap,
//    4 = Port, M = Measure, C = Cut chip, J = Junctions, O = Open end, P = Ports.
//    Shortcuts are ignored while typing in a text field.
//  - Object mode picks whole Qiskit Metal components: click a component's
//    metal to select it (outlined in the viewer, listed as selected in the
//    Components list, and its options shown in the "inspector" below the list
//    with a Zoom button). Ctrl- or Shift-click adds / removes a component;
//    clicking empty space clears. Hovering outlines the component and shows a
//    tooltip with its name and class.
//  - Metal mode picks individual metal shapes; Gap mode picks the gap
//    (cutout) shapes. A click on the other kind picks nothing. Selected
//    shapes are listed in a "Selected shapes (n)" panel (numbered; the first
//    is the "target" for Subtract). Ctrl/Shift+click adds/removes. Hovering
//    shows "<component> · <element>" and "layer L · <kind>".
//  - Choosing a component in the Components list while in Metal / Gap mode
//    selects all of that component's metal shapes / gap shapes.
//  - Esc clears the selection (and closes an open select menu first).
//
// Fixture: e2e_design.py (Q1 TransmonPocket at the origin: pad_top, pad_bot,
// the pocket cutout rect_pk, the junction rect_jj; 'feed' CPW: trace + cut).
//
// !! Run only against the isolated instance (see helpers.js).
import { expect, test } from '@playwright/test'
import {
  btn, clickShape, clickWorld, componentItem, coords, freshDesignCopy, inspector, loadDesign, newViewerPage,
  selectedCount, selectedOverlay, shapeIds, shapesPanel, tooltip, viewBox, viewer, worldToScreen,
} from './viewer-helpers.js'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let page
let ids

test.beforeAll(async ({ browser }) => {
  page = await newViewerPage(browser)
  await loadDesign(page, freshDesignCopy())
  ids = await shapeIds(page)
})
test.afterAll(async () => {
  await page.context().close().catch(() => {})
})
// Every test starts in Object mode, nothing selected, filter empty, whole design in view.
test.beforeEach(async () => {
  await page.getByRole('searchbox').fill('')
  await page.getByRole('button', { name: 'Fit design' }).click()
  await page.keyboard.press('1')
  await page.keyboard.press('Escape')
  await page.mouse.move(2, 2)
})

const selectBtn = (name) => page.getByRole('button', { name: `Select ${name}` })
const tool = (name) => page.getByRole('toolbar', { name: 'Viewer tools' }).getByRole('button', { name })
const isSelected = (name) => expect(componentItem(page, name)).toHaveClass(/\bselected\b/)
const notSelected = (name) => expect(componentItem(page, name)).not.toHaveClass(/\bselected\b/)

test.describe('tool shortcuts and the select menu', () => {
  test('the viewer starts in Object select mode', async () => {
    await expect(selectBtn('Object')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-component/)
    await expect(coords(page)).toHaveText('Drag to pan · scroll to zoom · click to select')
  })

  test('keys 1 / 2 / 3 switch the select tool between Object, Metal and Gap (the button shows the last kind)', async () => {
    await page.keyboard.press('2')
    await expect(selectBtn('Metal')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-metal/)
    await page.keyboard.press('3')
    await expect(selectBtn('Gap')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-gap/)
    await page.keyboard.press('1')
    await expect(selectBtn('Object')).toHaveAttribute('aria-pressed', 'true')
  })

  test('keys M / C / J / O / P activate Measure, Cut chip, Junctions, Open end and Ports; the select tool goes inactive', async () => {
    const cases = [['m', /Measure/], ['c', 'Cut chip'], ['j', 'Junctions'], ['o', 'Open end'], ['p', 'Ports']]
    for (const [k, name] of cases) {
      await page.keyboard.press(k)
      await expect(tool(name)).toHaveAttribute('aria-pressed', 'true')
      await expect(selectBtn('Object')).toHaveAttribute('aria-pressed', 'false')
    }
    // Clicking the select tool's main button returns to select.
    await selectBtn('Object').click()
    await expect(selectBtn('Object')).toHaveAttribute('aria-pressed', 'true')
    await expect(tool('Ports')).toHaveAttribute('aria-pressed', 'false')
  })

  test('after Metal, leaving for Measure and clicking the select button returns to Metal (last used kind)', async () => {
    await page.keyboard.press('2')
    await page.keyboard.press('m')
    await expect(selectBtn('Metal')).toHaveAttribute('aria-pressed', 'false')
    await selectBtn('Metal').click()
    await expect(page.locator('.design-viewer')).toHaveClass(/mode-metal/)
  })

  test('the caret opens an Object / Metal / Gap / Port menu with shortcut hints; picking an item selects it and closes the menu', async () => {
    await page.getByRole('button', { name: 'Choose what the select tool picks' }).click()
    const menu = page.getByRole('menu', { name: 'Select tool' })
    await expect(menu.getByRole('menuitemradio')).toHaveCount(4)
    await expect(menu.getByRole('menuitemradio', { name: /Object/ })).toHaveAttribute('aria-checked', 'true')
    await expect(menu.getByRole('menuitemradio', { name: /Gap/ })).toContainText('3')
    await expect(menu.getByRole('menuitemradio', { name: /Port/ })).toContainText('4')
    await menu.getByRole('menuitemradio', { name: /Gap/ }).click()
    await expect(menu).toHaveCount(0)
    await expect(selectBtn('Gap')).toHaveAttribute('aria-pressed', 'true')
  })

  test('Esc closes an open select menu first (the selection stays), a click elsewhere closes it too', async () => {
    await componentItem(page, 'Q1').click()
    await page.getByRole('button', { name: 'Choose what the select tool picks' }).click()
    await expect(page.getByRole('menu', { name: 'Select tool' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu', { name: 'Select tool' })).toHaveCount(0)
    await isSelected('Q1')
    await page.getByRole('button', { name: 'Choose what the select tool picks' }).click()
    await page.getByRole('heading', { name: 'Display' }).click()
    await expect(page.getByRole('menu', { name: 'Select tool' })).toHaveCount(0)
  })

  test('shortcut keys are ignored while typing in the component filter', async () => {
    const filter = page.getByRole('searchbox')
    await filter.click()
    await filter.pressSequentially('m2c')
    await expect(filter).toHaveValue('m2c')
    await expect(selectBtn('Object')).toHaveAttribute('aria-pressed', 'true')
    await expect(tool(/Measure/)).toHaveAttribute('aria-pressed', 'false')
  })
})

test.describe('Object mode', () => {
  test('clicking a component in the viewer selects it: outlined, highlighted in the list, options shown', async () => {
    await clickShape(page, ids['Q1.pad_top'])
    await isSelected('Q1')
    await notSelected('feed')
    await expect(selectedOverlay(page)).not.toHaveCount(0)
    // Every shape of Q1 (4) is outlined, none of the feed's.
    await expect(page.locator('svg.design-svg .overlay-selected [data-comp="Q1"]')).toHaveCount(4)
    await expect(page.locator('svg.design-svg .overlay-selected [data-comp="feed"]')).toHaveCount(0)
    await expect(inspector(page).getByRole('heading', { name: 'Q1' })).toBeVisible()
    await expect(inspector(page)).toContainText('TransmonPocket · 4 shapes')
    await expect(inspector(page)).toContainText('pos_x')
    await expect(inspector(page)).toContainText('455um') // pad_width from the script
  })

  test('clicking another component replaces the selection; clicking empty space clears it', async () => {
    await clickShape(page, ids['Q1.pad_top'])
    await clickShape(page, ids['feed.trace'])
    await isSelected('feed')
    await notSelected('Q1')
    await expect(inspector(page).getByRole('heading', { name: 'feed' })).toBeVisible()
    await expect(inspector(page)).toContainText('Feedline')
    await clickWorld(page, 0.8, 0.8) // bare ground plane
    await notSelected('feed')
    await expect(inspector(page)).toHaveCount(0)
  })

  test('Ctrl-click and Shift-click add components; the inspector follows the last one clicked', async () => {
    await clickShape(page, ids['Q1.pad_top'])
    await clickShape(page, ids['feed.trace'], 'Control')
    await isSelected('Q1')
    await isSelected('feed')
    await expect(inspector(page).getByRole('heading', { name: 'feed' })).toBeVisible()
    await page.keyboard.press('Escape')
    await clickShape(page, ids['feed.trace'])
    await clickShape(page, ids['Q1.pad_bot'], 'Shift') // Shift adds as well
    await isSelected('Q1')
    await isSelected('feed')
  })

  test('Ctrl-clicking a selected component again removes it from the selection (outline, list and inspector)', async () => {
    await clickShape(page, ids['Q1.pad_top'])
    await clickShape(page, ids['feed.trace'], 'Control')
    await clickShape(page, ids['Q1.pad_top'], 'Control') // toggles Q1 off
    await expect(page.locator('svg.design-svg .overlay-selected [data-comp="Q1"]')).toHaveCount(0) // outline is gone
    await isSelected('feed')
    await notSelected('Q1')
  })

  test('hovering a component outlines it and shows a tooltip with its name and class', async () => {
    const p = await worldToScreen(page, 0, 0.06)
    await page.mouse.move(p.x, p.y)
    await expect(tooltip(page)).toContainText('Q1')
    await expect(tooltip(page)).toContainText('TransmonPocket')
    await expect(page.locator('svg.design-svg .overlay-hovered [data-comp="Q1"]')).not.toHaveCount(0)
    await page.mouse.move(2, 2) // off the drawing
    await expect(tooltip(page)).toHaveCount(0)
  })

  test('the tooltip is not shown over bare ground', async () => {
    const p = await worldToScreen(page, 0.8, 0.8)
    await page.mouse.move(p.x, p.y)
    await expect(coords(page)).toContainText('x 800.00 µm')
    await expect(tooltip(page)).toHaveCount(0)
  })

  test('Esc clears the component selection', async () => {
    await componentItem(page, 'Q1').click()
    await expect(inspector(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await notSelected('Q1')
    await expect(inspector(page)).toHaveCount(0)
    await expect(selectedOverlay(page)).toHaveCount(0)
  })
})

test.describe('component list', () => {
  test('lists every component with its class, and the count in the heading', async () => {
    await expect(page.getByRole('heading', { name: /^Components/ })).toContainText('(2)')
    await expect(page.locator('.component-item')).toHaveCount(2)
    await expect(componentItem(page, 'Q1').locator('.component-class')).toHaveText('TransmonPocket')
    await expect(componentItem(page, 'feed').locator('.component-class')).toHaveText('Feedline')
  })

  test('the filter matches the component name or its class, case-insensitively', async () => {
    const filter = page.getByRole('searchbox')
    await filter.fill('q1')
    await expect(page.locator('.component-item')).toHaveCount(1)
    await expect(componentItem(page, 'Q1')).toBeVisible()
    await filter.fill('FEEDLINE') // by class
    await expect(page.locator('.component-item')).toHaveCount(1)
    await expect(componentItem(page, 'feed')).toBeVisible()
    await filter.fill('nothing-matches')
    await expect(page.locator('.component-item')).toHaveCount(0)
    await filter.fill('')
    await expect(page.locator('.component-item')).toHaveCount(2)
  })

  test('clicking an entry selects the component (viewer outline + inspector); clicking it again deselects', async () => {
    await componentItem(page, 'Q1').click()
    await isSelected('Q1')
    await expect(inspector(page).getByRole('heading', { name: 'Q1' })).toBeVisible()
    await expect(page.locator('svg.design-svg .overlay-selected [data-comp="Q1"]')).toHaveCount(4)
    await componentItem(page, 'Q1').click()
    await notSelected('Q1')
    await expect(inspector(page)).toHaveCount(0)
  })

  test('Ctrl-clicking entries builds a multi-selection; a plain click goes back to one', async () => {
    await componentItem(page, 'Q1').click()
    await componentItem(page, 'feed').click({ modifiers: ['Control'] })
    await isSelected('Q1')
    await isSelected('feed')
    await componentItem(page, 'feed').click()
    await isSelected('feed')
    await notSelected('Q1')
  })

  test('the inspector Zoom button zooms the viewer onto the component', async () => {
    const before = await viewBox(page)
    await componentItem(page, 'Q1').click()
    await inspector(page).getByRole('button', { name: /Zoom/ }).click()
    await expect.poll(async () => (await viewBox(page))[2]).toBeLessThan(before[2] * 0.7)
    const vb = await viewBox(page)
    expect(vb[0] < 0 && vb[0] + vb[2] > 0).toBeTruthy() // Q1 is centered on the origin
  })

  test('double-clicking an entry zooms to that component', async () => {
    const before = await viewBox(page)
    await componentItem(page, 'Q1').dblclick()
    await expect.poll(async () => (await viewBox(page))[2]).toBeLessThan(before[2] * 0.7)
  })

  test('hovering an entry outlines that component in the viewer', async () => {
    await componentItem(page, 'feed').hover()
    await expect(page.locator('svg.design-svg .overlay-hovered [data-comp="feed"]')).not.toHaveCount(0)
    await expect(componentItem(page, 'feed')).toHaveClass(/hovered/)
    await page.mouse.move(2, 2)
    await expect(page.locator('svg.design-svg .overlay-hovered')).toHaveCount(0)
  })
})

test.describe('Metal and Gap modes: selecting shapes', () => {
  test('Metal mode shows the Selected shapes panel with a hint; the footer explains the tool', async () => {
    await expect(shapesPanel(page)).toHaveCount(0) // Object mode: no shape panel
    await page.keyboard.press('2')
    await expect(shapesPanel(page)).toBeVisible()
    await expect(selectedCount(page)).toHaveText('(0)')
    await expect(shapesPanel(page)).toContainText('The first shape you pick is the target for Subtract')
    await expect(coords(page)).toContainText('Click a metal shape')
  })

  test('clicking a pad selects just that shape: listed with layer and area, size stats shown', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q1.pad_top'])
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).getByTitle('Q1 · pad_top')).toBeVisible()
    await expect(shapesPanel(page).locator('.shape-meta')).toContainText('L1')
    // pad_top is 455 um x 90 um.
    await expect(shapesPanel(page).locator('dl')).toContainText('455 µm')
    await expect(shapesPanel(page).locator('dl')).toContainText('90 µm')
    await expect(page.locator('svg.design-svg .overlay-selected [data-shape="' + ids['Q1.pad_top'] + '"]')).toHaveCount(1)
  })

  test('hovering a shape shows "<component> · <element>" and its layer and kind', async () => {
    await page.keyboard.press('2')
    const p = await worldToScreen(page, 0, 0.06)
    await page.mouse.move(p.x, p.y)
    await expect(tooltip(page)).toContainText('Q1 · pad_top')
    await expect(tooltip(page)).toContainText('layer 1 · poly')
  })

  test('Ctrl/Shift-click adds and removes shapes; the first picked is the numbered target', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q1.pad_top'])
    await clickShape(page, ids['Q1.pad_bot'], 'Control')
    await expect(selectedCount(page)).toHaveText('(2)')
    const rows = shapesPanel(page).locator('ol.shape-list li')
    await expect(rows.nth(0)).toContainText('Q1 · pad_top')
    await expect(rows.nth(0)).toContainText('target')
    await expect(rows.nth(1)).toContainText('Q1 · pad_bot')
    await expect(shapesPanel(page)).toContainText('Subtract: Q1 · pad_top − Q1 · pad_bot')
    await clickShape(page, ids['feed.trace'], 'Shift')
    await expect(selectedCount(page)).toHaveText('(3)')
    await clickShape(page, ids['Q1.pad_bot'], 'Control') // toggles off
    await expect(selectedCount(page)).toHaveText('(2)')
    await expect(shapesPanel(page).getByTitle('Q1 · pad_bot')).toHaveCount(0)
  })

  test('a plain click on another shape replaces the selection; a click on empty space clears it', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q1.pad_top'])
    await clickShape(page, ids['Q1.pad_bot'], 'Control')
    await clickShape(page, ids['Q1.pad_bot'])
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).getByTitle('Q1 · pad_bot')).toBeVisible()
    await clickWorld(page, 0.8, 0.8)
    await expect(selectedCount(page)).toHaveText('(0)')
  })

  test('the panel can make another shape the Subtract target, remove one shape, and clear all', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q1.pad_top'])
    await clickShape(page, ids['Q1.pad_bot'], 'Control')
    await shapesPanel(page).getByRole('button', { name: 'target', exact: true }).click()
    await expect(shapesPanel(page).locator('ol.shape-list li').first()).toContainText('Q1 · pad_bot')
    await shapesPanel(page).getByRole('button', { name: 'Remove Q1 · pad_bot from selection' }).click()
    await expect(selectedCount(page)).toHaveText('(1)')
    await shapesPanel(page).getByTitle('Clear selection (Esc)').click()
    await expect(selectedCount(page)).toHaveText('(0)')
  })

  test('"Zoom to selection" zooms the viewer onto the selected shapes', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q1.pad_top'])
    const before = await viewBox(page)
    await shapesPanel(page).getByTitle('Zoom to selection').click()
    await expect.poll(async () => (await viewBox(page))[2]).toBeLessThan(before[2] * 0.6)
  })

  test('Metal mode ignores gaps: clicking inside the pocket cutout selects nothing', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q1.pad_top'])
    await clickWorld(page, -0.28, 0.25) // inside the pocket, not on a pad
    await expect(selectedCount(page)).toHaveText('(0)')
  })

  test('Gap mode selects gap (cutout) shapes, e.g. the pocket, and shows them as "cutout"', async () => {
    await page.keyboard.press('3')
    await expect(coords(page)).toContainText('Click a gap region')
    await clickWorld(page, -0.28, 0.25)
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).getByTitle('Q1 · rect_pk')).toBeVisible()
    await expect(shapesPanel(page).locator('.shape-meta')).toContainText('cutout')
    const p = await worldToScreen(page, 0.28, 0.25)
    await page.mouse.move(p.x, p.y)
    await expect(tooltip(page)).toContainText('Q1 · rect_pk')
    await expect(tooltip(page)).toContainText('layer 1 · cutout')
  })

  test('Gap mode never selects metal: clicking a pad that sits inside the pocket cutout selects the gap under it', async () => {
    await page.keyboard.press('3')
    await clickShape(page, ids['Q1.pad_top'])
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).getByTitle('Q1 · rect_pk')).toBeVisible()
    await expect(shapesPanel(page).getByTitle('Q1 · pad_top')).toHaveCount(0)
  })

  test('Gap mode: clicking bare ground (no gap there) selects nothing', async () => {
    await page.keyboard.press('3')
    await clickShape(page, ids['Q1.pad_top'])
    await clickWorld(page, 0.8, 0.8)
    await expect(selectedCount(page)).toHaveText('(0)')
  })

  test('choosing a component in the list in Metal mode selects all its metal shapes (pads and junction, not the pocket)', async () => {
    await page.keyboard.press('2')
    await componentItem(page, 'Q1').click()
    await expect(selectedCount(page)).toHaveText('(3)')
    for (const t of ['Q1 · pad_top', 'Q1 · pad_bot', 'Q1 · rect_jj']) await expect(shapesPanel(page).getByTitle(t)).toBeVisible()
    await expect(shapesPanel(page).getByTitle('Q1 · rect_pk')).toHaveCount(0)
  })

  test('choosing a component in the list in Gap mode selects its gap shapes', async () => {
    await page.keyboard.press('3')
    await componentItem(page, 'feed').click()
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).getByTitle('feed · cut')).toBeVisible()
    await componentItem(page, 'Q1').click()
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).getByTitle('Q1 · rect_pk')).toBeVisible()
  })

  test('Esc clears the shape selection', async () => {
    await page.keyboard.press('2')
    await clickShape(page, ids['Q1.pad_top'])
    await expect(selectedCount(page)).toHaveText('(1)')
    await page.keyboard.press('Escape')
    await expect(selectedCount(page)).toHaveText('(0)')
  })

  test('the inspector (component options) is an Object-mode feature: it is hidden in Metal mode', async () => {
    await componentItem(page, 'Q1').click()
    await expect(inspector(page)).toBeVisible()
    await page.keyboard.press('2')
    await expect(inspector(page)).toHaveCount(0)
  })
})

test('the viewer element is the drawing surface named "Design layout"', async () => {
  await expect(viewer(page)).toBeVisible()
  await expect(btn(page, 'Fit design')).toBeVisible()
})
