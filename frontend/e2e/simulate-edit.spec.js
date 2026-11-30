// Simulate page: editing the geometry with boolean operations (Unite,
// Subtract, Merge into ground) and Undo / Redo.
//
// How it works (UI):
//  - Switch the select tool to Metal (key 2) and pick shapes (see
//    simulate-select.spec.js). The "Selected shapes" panel then offers
//      * Unite          - merge the selected shapes into ONE new shape (needs >= 2)
//      * Subtract       - first-picked shape (the "target") minus all the others (needs >= 2)
//      * Merge into ground - make the selected metal part of the ground plane
//                           (needs >= 1 plain metal shape; not cutouts, not junction shapes)
//      * "Keep tool shapes" - keep the original shapes after Subtract
//    The result replaces the operands (unless kept) and becomes the selection;
//    its "Made from" line lists the source shapes. Operands must be on the same layer.
//  - Every edit goes to the backend (POST /api/design/boolean) which returns
//    the whole new geometry. A failed operation shows the backend message in
//    the panel and changes nothing.
//  - Undo / Redo (toolbar buttons "Undo" / "Redo", or Ctrl+Z, Ctrl+Y and
//    Ctrl+Shift+Z) step through unite/subtract edits; they are disabled when
//    there is nothing to undo/redo, and Ctrl+Z is left to a text field when
//    typing in one.
//  - Reload re-runs the script: unite/subtract edits are reset, ground merges
//    are kept. Close (and Clear saved data) warn about what they discard.
//  - Clicking the same spot again in Metal/Gap mode picks the next shape
//    underneath (stacked shapes), like KLayout.
//
// Fixture: e2e_layers.py - Q1 (layer 1, top pad x -727..-272 um, y 15..105 um),
// 'strap' bar (layer 1, x -600..-400 um, y 45..75 um, lying inside Q1's top
// pad), Q2 (layer 2) and 'wire2' (layer 2, an isolated 10 um bar).
//
// !! Run only against the isolated instance (see helpers.js).
import { expect, test } from '@playwright/test'
import {
  btn, clickWorld, copyFixture, currentDesign, LAYERS_SCRIPT, importAndWait, key, newViewerPage, redoBtn,
  selectedCount, shapeIds, shapesPanel, undoBtn,
} from './viewer-helpers.js'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let page
let ids
// World points (mm): only Q1's top pad / the pad and the strap on top of it / only wire2.
const PAD_ONLY = [-0.65, 0.06]
const PAD_AND_STRAP = [-0.5, 0.06]
const WIRE2 = [0, -0.5]
const Q2_PAD = [0.5, 0.06]

test.beforeAll(async ({ browser }) => {
  page = await newViewerPage(browser)
  await page.goto('/simulate')
  await importAndWait(page, copyFixture(LAYERS_SCRIPT), 4)
  ids = await shapeIds(page)
})
test.afterAll(async () => {
  await page.context().close().catch(() => {})
})

// Back to a known state: Metal mode, no selection, all unite/subtract edits undone.
test.beforeEach(async () => {
  await page.getByRole('searchbox').fill('')
  await page.getByRole('button', { name: 'Fit design' }).click() // (also moves focus out of the text field)
  await page.keyboard.press('2')
  await page.keyboard.press('Escape')
  while (await undoBtn(page).isEnabled()) {
    await undoBtn(page).click()
    await page.waitForTimeout(150)
  }
})

const at = ([x, y], modifier) => clickAt(x, y, modifier)
async function clickAt(x, y, modifier) {
  if (modifier) await page.keyboard.down(modifier)
  await clickWorld(page, x, y)
  if (modifier) await page.keyboard.up(modifier)
}
const item = (title) => shapesPanel(page).getByTitle(title)
const unite = () => shapesPanel(page).getByRole('button', { name: /Unite/ })
const subtract = () => shapesPanel(page).getByRole('button', { name: /Subtract/ })
const ground = () => shapesPanel(page).getByRole('button', { name: /Merge into ground/ })
const shapes = async () => {
  const j = await currentDesign(page)
  return (j.full_design ?? j.design).shapes
}
const shapeNames = async () => (await shapes()).filter((s) => !s.ground).map((s) => `${s.component}.${s.element}`).sort()

// Select Q1's top pad and the strap (Ctrl-click on the overlap picks the
// shape stacked at that spot that is not the pad yet).
async function selectPadThenStrap() {
  await at(PAD_ONLY)
  await expect(item('Q1 · pad_top')).toBeVisible()
  await at(PAD_AND_STRAP, 'Control')
  await expect(selectedCount(page)).toHaveText('(2)')
  await expect(item('strap · bar')).toBeVisible()
}

test.describe('selecting stacked shapes', () => {
  test('clicking the same spot again selects the next shape underneath (pad <-> strap)', async () => {
    await at(PAD_AND_STRAP)
    await expect(selectedCount(page)).toHaveText('(1)')
    const first = (await shapesPanel(page).locator('.shape-label').first().getAttribute('title'))
    expect(['Q1 · pad_top', 'strap · bar']).toContain(first)
    await at(PAD_AND_STRAP)
    const second = (await shapesPanel(page).locator('.shape-label').first().getAttribute('title'))
    expect(['Q1 · pad_top', 'strap · bar']).toContain(second)
    expect(second).not.toBe(first)
    await at(PAD_AND_STRAP)
    expect(await shapesPanel(page).locator('.shape-label').first().getAttribute('title')).toBe(first)
  })
})

test.describe('Unite / Subtract', () => {
  test('the boolean buttons need at least two shapes; Merge into ground needs at least one', async () => {
    await expect(unite()).toBeDisabled()
    await expect(subtract()).toBeDisabled()
    await expect(ground()).toBeDisabled()
    await at(PAD_ONLY)
    await expect(unite()).toBeDisabled()
    await expect(subtract()).toBeDisabled()
    await expect(ground()).toBeEnabled()
    await at(PAD_AND_STRAP, 'Control')
    await expect(unite()).toBeEnabled()
    await expect(subtract()).toBeEnabled()
  })

  test('Unite replaces the two shapes by one new shape, selects it, and lists what it was made from', async () => {
    const before = await shapeNames()
    await selectPadThenStrap()
    await unite().click()
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(shapesPanel(page).locator('dl')).toContainText('Made from')
    await expect(shapesPanel(page).locator('dl')).toContainText('Q1.pad_top')
    await expect(shapesPanel(page).locator('dl')).toContainText('strap.bar')
    const after = await shapeNames()
    expect(after).toHaveLength(before.length - 1) // two operands out, one result in
    expect(after).not.toContain('Q1.pad_top')
    expect(after).not.toContain('strap.bar')
    await expect(undoBtn(page)).toBeEnabled()
    await expect(redoBtn(page)).toBeDisabled()
  })

  test('"Keep tool shapes" (Subtract only; Unite always merges its operands) keeps the tool shapes next to the result', async () => {
    const before = await shapeNames()
    await selectPadThenStrap() // target pad_top, tool strap_bar
    await shapesPanel(page).getByLabel('Keep tool shapes').check()
    await subtract().click()
    await expect(undoBtn(page)).toBeEnabled()
    const after = await shapeNames()
    expect(after).toHaveLength(before.length) // target replaced by the result, tool kept
    expect(after).not.toContain('Q1.pad_top')
    expect(after).toContain('strap.bar')
    await shapesPanel(page).getByLabel('Keep tool shapes').uncheck()
  })

  test('Subtract removes the other shapes from the target (the first picked): pad minus strap', async () => {
    const before = await shapeNames()
    await selectPadThenStrap() // target = pad_top
    await expect(shapesPanel(page)).toContainText('Subtract: Q1 · pad_top − strap · bar')
    await subtract().click()
    await expect(selectedCount(page)).toHaveText('(1)')
    const after = await shapeNames()
    expect(after).toHaveLength(before.length - 1)
    expect(after).not.toContain('strap.bar')
    // The result is the pad with a bar-shaped notch: still one shape, smaller area than the pad's 455 x 90 um.
    const area = (await shapesPanel(page).locator('.shape-meta').first().innerText()).match(/([\d.]+) (µm²|mm²)/)
    expect(area).not.toBeNull()
    const areaUm2 = Number(area[1]) * (area[2] === 'mm²' ? 1e6 : 1)
    expect(areaUm2).toBeLessThan(455 * 90)
  })

  test('the "target" can be changed in the panel: strap minus pad is empty and reported as an error, nothing changes', async () => {
    const before = await shapeNames()
    await selectPadThenStrap()
    await shapesPanel(page).getByRole('button', { name: 'target', exact: true }).click() // strap is now first
    await expect(shapesPanel(page)).toContainText('Subtract: strap · bar − Q1 · pad_top')
    await subtract().click()
    await expect(shapesPanel(page).locator('.shape-error')).toBeVisible()
    expect(await shapeNames()).toEqual(before)
    await expect(undoBtn(page)).toBeDisabled()
  })

  test('operands on different layers are rejected with the backend message; nothing changes', async () => {
    const before = await shapeNames()
    await at(PAD_ONLY)
    await at(Q2_PAD, 'Control')
    await expect(selectedCount(page)).toHaveText('(2)')
    await unite().click()
    await expect(shapesPanel(page).locator('.shape-error')).toBeVisible()
    expect(await shapeNames()).toEqual(before)
    // The message goes away when the selection changes.
    await at([0.8, 0.8])
    await expect(shapesPanel(page).locator('.shape-error')).toHaveCount(0)
  })
})

test.describe('Undo / Redo', () => {
  test('Undo and Redo are disabled on a design with no edits, and Ctrl+Z does nothing', async () => {
    await btn(page, /Reload/).click() // a fresh run has an empty history (the beforeEach left redo steps)
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('4 components', { timeout: 120_000 })
    await expect(undoBtn(page)).toBeDisabled()
    await expect(redoBtn(page)).toBeDisabled()
    const before = await shapeNames()
    await key(page, 'Control+z')
    expect(await shapeNames()).toEqual(before)
  })

  test('Undo (button) restores the operands and enables Redo; Redo (button) applies the edit again', async () => {
    const original = await shapeNames()
    await selectPadThenStrap()
    await unite().click()
    await expect(undoBtn(page)).toBeEnabled()
    const united = await shapeNames()
    await undoBtn(page).click()
    await expect(redoBtn(page)).toBeEnabled()
    await expect(undoBtn(page)).toBeDisabled()
    expect(await shapeNames()).toEqual(original)
    await redoBtn(page).click()
    await expect(undoBtn(page)).toBeEnabled()
    await expect(redoBtn(page)).toBeDisabled()
    expect(await shapeNames()).toEqual(united)
  })

  test('Ctrl+Z undoes, Ctrl+Y and Ctrl+Shift+Z redo', async () => {
    const original = await shapeNames()
    await selectPadThenStrap()
    await unite().click()
    await expect(undoBtn(page)).toBeEnabled()
    const united = await shapeNames()
    await key(page, 'Control+z')
    await expect(redoBtn(page)).toBeEnabled()
    expect(await shapeNames()).toEqual(original)
    await key(page, 'Control+y')
    await expect(redoBtn(page)).toBeDisabled()
    expect(await shapeNames()).toEqual(united)
    await key(page, 'Control+z')
    await expect(redoBtn(page)).toBeEnabled()
    await key(page, 'Control+Shift+z')
    await expect(redoBtn(page)).toBeDisabled()
    expect(await shapeNames()).toEqual(united)
  })

  test('several edits undo one at a time, newest first', async () => {
    const original = await shapeNames()
    await selectPadThenStrap()
    await unite().click() // edit 1: the two shapes become one
    await expect(undoBtn(page)).toBeEnabled()
    const afterOne = await shapeNames()
    await at(WIRE2)
    await ground().click() // edit 2 (a ground merge)
    await undoBtn(page).click()
    await expect(undoBtn(page)).toBeEnabled() // edit 1 is still undoable
    expect(await shapeNames()).toEqual(afterOne)
    await undoBtn(page).click()
    await expect(undoBtn(page)).toBeDisabled()
    expect(await shapeNames()).toEqual(original)
  })

  test('a new edit after Undo drops the redo history', async () => {
    await selectPadThenStrap()
    await unite().click()
    await undoBtn(page).click()
    await expect(redoBtn(page)).toBeEnabled()
    await selectPadThenStrap()
    await subtract().click()
    await expect(undoBtn(page)).toBeEnabled()
    await expect(redoBtn(page)).toBeDisabled()
  })

  test('Ctrl+Z typed into the component filter is left to the text field (no undo)', async () => {
    await selectPadThenStrap()
    await unite().click()
    await expect(undoBtn(page)).toBeEnabled()
    const united = await shapeNames()
    const filter = page.getByRole('searchbox')
    await filter.click()
    await filter.press('Control+z')
    await page.waitForTimeout(300)
    expect(await shapeNames()).toEqual(united)
    await expect(undoBtn(page)).toBeEnabled()
    await filter.fill('')
  })
})

test.describe('Merge into ground', () => {
  test('is refused for gaps (cutouts) and for junction shapes, with an explanation for junctions', async () => {
    await page.keyboard.press('3')
    await at([-0.28 - 0.5, 0.25]) // inside Q1's pocket: a gap shape
    await expect(selectedCount(page)).toHaveText('(1)')
    await expect(ground()).toBeDisabled()
    await page.keyboard.press('2')
    await page.getByRole('button', { name: 'Fit design' }).click()
    // Q1's junction sits between the pads (x -500 um, y 0).
    await at([-0.5, 0])
    await expect(item('Q1 · rect_jj')).toBeVisible()
    await expect(ground()).toBeDisabled()
    await expect(shapesPanel(page)).toContainText("Junction shapes can't be merged into ground")
  })

  test('merging a shape makes it part of the ground plane: no longer drawn as metal, flagged in the backend, and listed when closing', async () => {
    await at(WIRE2)
    await expect(item('wire2 · bar')).toBeVisible()
    await expect(page.locator(`svg.design-svg .layer-metal [data-shape="${ids['wire2.bar']}"]`)).toHaveCount(1)
    await ground().click()
    await expect(selectedCount(page)).toHaveText('(0)')
    await expect(page.locator(`svg.design-svg .layer-metal [data-shape="${ids['wire2.bar']}"]`)).toHaveCount(0)
    const s = (await shapes()).find((x) => x.id === ids['wire2.bar'])
    expect(s.ground).toBe(true)
    // Closing the design warns that the merge would be discarded.
    page.dialogs.length = 0
    page.removeAllListeners('dialog')
    page.on('dialog', (d) => {
      page.dialogs.push(d.message())
      return d.dismiss() // keep the design
    })
    await btn(page, /Close/).click()
    await expect.poll(() => page.dialogs.length).toBe(1)
    expect(page.dialogs[0]).toContain('1 shape(s) merged into ground')
    await expect(page.locator('.script-path')).toHaveText('e2e_layers.py')
  })

  test('a ground merge survives Reload (unlike unite / subtract edits, which are reset)', async () => {
    await at(WIRE2) // (the merge of the previous test was undone by the reset before this test)
    await ground().click()
    await expect(selectedCount(page)).toHaveText('(0)')
    await selectPadThenStrap()
    await unite().click()
    await expect(undoBtn(page)).toBeEnabled()
    page.removeAllListeners('dialog')
    page.on('dialog', (d) => d.accept())
    await btn(page, /Reload/).click()
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('4 components', { timeout: 120_000 })
    await expect(undoBtn(page)).toBeDisabled() // the unite is gone ...
    const names = await shapeNames()
    expect(names).toContain('Q1.pad_top')
    expect(names).toContain('strap.bar')
    const s = (await shapes()).find((x) => x.component === 'wire2' && x.element === 'bar')
    expect(s.ground).toBe(true) // ... the ground merge is kept
    ids = await shapeIds(page)
    await expect(page.locator(`svg.design-svg .layer-metal [data-shape="${ids['wire2.bar']}"]`)).toHaveCount(0)
  })

  test('Clear saved data forgets the ground merge and reloads the script fresh', async () => {
    await btn(page, /Clear saved data/).click()
    await expect(page.getByText(/Running script… [0-9]+ s/)).toBeVisible()
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('4 components', { timeout: 120_000 })
    const s = (await shapes()).find((x) => x.component === 'wire2' && x.element === 'bar')
    expect(s.ground).toBeFalsy()
    ids = await shapeIds(page)
    await expect(page.locator(`svg.design-svg .layer-metal [data-shape="${ids['wire2.bar']}"]`)).toHaveCount(1)
  })

  test('the dialog of Clear saved data lists the edits that are discarded', async () => {
    await page.keyboard.press('2')
    await at(WIRE2)
    await ground().click()
    await expect(selectedCount(page)).toHaveText('(0)')
    page.dialogs.length = 0
    page.removeAllListeners('dialog')
    page.on('dialog', (d) => {
      page.dialogs.push(d.message())
      return d.accept()
    })
    await btn(page, /Clear saved data/).click()
    await expect.poll(() => page.dialogs.length).toBe(1)
    expect(page.dialogs[0]).toContain('1 shape(s) merged into ground')
    await expect(page.getByText(/Running script… [0-9]+ s/)).toBeVisible()
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('4 components', { timeout: 120_000 })
  })
})

test.describe('Close with edits', () => {
  test('Close lists unite/subtract edits, asks first, and Cancel keeps the design', async () => {
    await selectPadThenStrap()
    await unite().click()
    await expect(undoBtn(page)).toBeEnabled()
    page.dialogs.length = 0
    page.removeAllListeners('dialog')
    page.on('dialog', (d) => {
      page.dialogs.push(d.message())
      return d.dismiss()
    })
    await btn(page, /Close/).click()
    await expect.poll(() => page.dialogs.length).toBe(1)
    expect(page.dialogs[0]).toContain('unite/subtract edits')
    expect(page.dialogs[0]).toContain('The script file is not changed')
    await expect(page.locator('.script-path')).toHaveText('e2e_layers.py')
    await expect(undoBtn(page)).toBeEnabled()
  })

  test('confirming Close drops the design and its undo history', async () => {
    page.removeAllListeners('dialog')
    page.on('dialog', (d) => d.accept())
    await btn(page, /Close/).click()
    await expect(page.getByRole('heading', { name: 'No design loaded' })).toBeVisible()
    await expect(undoBtn(page)).toBeDisabled()
  })
})
