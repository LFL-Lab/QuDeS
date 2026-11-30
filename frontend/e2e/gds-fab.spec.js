// GDS 4 Fab (/gds4fab), against the real backend (KLayout's database).
//
// Rules
//   - New starts an empty layout with one cell, TOP. Layers are added by number / datatype / name; the active layer
//     is where shapes are drawn; the eye hides a layer.
//   - Rectangle: drag on the canvas. Select: click a shape, drag it to move it, Delete removes it.
//   - Boolean: A <op> B into a result layer (new layers are created), over the cell being edited.
//   - Cells: add a cell, place instances of it in another cell (the tree shows "PAD x2").
//   - DRC: one "Run DRC" button; the rules are the backend's. The open QPDK rules that ship with the app are the
//     rule set the DRC tests pick: a metal minimum width of 2 um (MET.W.1) on layer 1/0. Violations are listed and
//     drawn; an edit makes the result stale.
//   - Layer metadata is saved next to the file (.gds4fab.json) and a KLayout .lyp is written with the names.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'

const canvas = (page) => page.getByTestId('gds-canvas')
const layerRow = (page, key) => page.getByTestId(`layer-${key}`)

async function drag(page, [x0, y0], [x1, y1]) {
  const box = await canvas(page).boundingBox()
  await page.mouse.move(box.x + x0, box.y + y0)
  await page.mouse.down()
  await page.mouse.move(box.x + (x0 + x1) / 2, box.y + (y0 + y1) / 2, { steps: 4 })
  await page.mouse.move(box.x + x1, box.y + y1, { steps: 4 })
  await page.mouse.up()
}

// the open QPDK rules that ship with the app
async function useQpdk(page) {
  const sets = page.getByRole('combobox', { name: 'DRC rule set' })
  await expect(sets.locator('option', { hasText: 'QPDK (gdsfactory quantum-rf-pdk) (built in)' }).first()).toBeAttached()
  await sets.selectOption('qpdk')
}

async function addLayer(page, number, name) {
  await page.getByLabel('New layer number').fill(String(number))
  await page.getByLabel('New layer name').fill(name)
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(layerRow(page, `${number}/0`)).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 900 })
  await page.goto('/gds4fab')
  await page.getByRole('button', { name: 'New layout' }).click()
  await expect(page.getByTestId('gds-file')).toContainText('untitled.gds')
})

test('a new layout has the TOP cell and no layers; layers are added and hidden', async ({ page }) => {
  await expect(page.getByTestId('gds-cell')).toContainText('TOP')
  await expect(page.getByText('No layers yet')).toBeVisible()
  await addLayer(page, 1, 'Metal')
  await addLayer(page, 2, 'Via')
  await expect(layerRow(page, '1/0')).toContainText('Metal')
  await layerRow(page, '2/0').getByRole('button', { name: 'Hide layer 2/0' }).click()
  await expect(layerRow(page, '2/0').getByRole('button', { name: 'Show layer 2/0' })).toBeVisible()
})

test('draw rectangles, AND them into a new layer, move and delete shapes', async ({ page }) => {
  await addLayer(page, 1, 'Metal')
  await addLayer(page, 2, 'Via')
  await page.getByRole('button', { name: /Rectangle/ }).click()
  await layerRow(page, '1/0').locator('.gf-layer-name').click()
  await drag(page, [150, 150], [330, 330])
  await expect(layerRow(page, '1/0')).toContainText('1')
  await layerRow(page, '2/0').locator('.gf-layer-name').click()
  await drag(page, [250, 250], [430, 400])
  await expect(page.getByTestId('layer-2/0').locator('.gf-count')).toHaveText('1')

  const panel = page.getByRole('region', { name: 'Boolean operations' })
  await panel.getByPlaceholder('e.g. 7/0').fill('7/0')
  await panel.getByRole('button', { name: 'Run' }).click()
  await expect(page.getByText('Result: 1 polygon on 7/0')).toBeVisible()
  await expect(layerRow(page, '7/0').locator('.gf-count')).toHaveText('1')

  // select the metal rectangle (outside the overlap) and move it by an exact amount, then delete it
  await page.getByRole('button', { name: /^Select/ }).click()
  await canvas(page).click({ position: { x: 170, y: 170 } })
  await expect(page.getByTestId('selection-summary')).toContainText('1 shape')
  const sel = page.getByRole('region', { name: 'Selection' })
  await sel.getByLabel('dx (um)').fill('20')
  await sel.getByRole('button', { name: 'Move' }).click()
  await expect(page.getByTestId('selection-summary')).toContainText('1 shape') // still selected after a move
  await sel.getByRole('button', { name: /Delete/ }).click()
  await expect(layerRow(page, '1/0').locator('.gf-count')).toHaveText('0')
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(layerRow(page, '1/0').locator('.gf-count')).toHaveText('1')
})

test('cells: add one, place two instances of it, see the hierarchy; open the child cell', async ({ page }) => {
  await addLayer(page, 1, 'Metal')
  await page.getByRole('tab', { name: 'Cells' }).click()
  await page.getByLabel('New cell name').fill('PAD')
  await page.getByRole('button', { name: /Add cell/ }).click()
  await page.getByRole('tree').or(page.getByTestId('cell-tree')).getByText('PAD').click()
  await expect(page.getByTestId('gds-cell')).toContainText('PAD')
  await page.getByRole('button', { name: /Rectangle/ }).click()
  await drag(page, [300, 200], [360, 250])
  await page.getByTestId('cell-tree').getByText('TOP').click()
  await page.getByRole('button', { name: /Instance/ }).click()
  await page.getByLabel('Cell to place').selectOption('PAD')
  const box = await canvas(page).boundingBox()
  await page.mouse.click(box.x + 200, box.y + 250)
  await page.mouse.click(box.x + 400, box.y + 150)
  await expect(page.getByTestId('cell-tree')).toContainText('x2')
  await expect(page.getByTestId('cell-tree').getByText('PAD')).toBeVisible()
})

test('DRC: Run DRC reports a shape that breaks the QPDK rules; an edit makes the result stale', async ({ page }) => {
  await addLayer(page, 1, 'Metal')
  await useQpdk(page)
  await expect(page.getByTestId('drc-summary')).toHaveCount(0)
  await page.getByRole('button', { name: /Rectangle/ }).click()
  await drag(page, [150, 150], [154, 330]) // 4 px, under 1 um at this zoom (about 5 px per um), far under QPDK's 2 um
  await expect(page.getByTestId('drc-summary')).toHaveCount(0) // nothing runs by itself
  await page.getByRole('button', { name: 'Run DRC' }).click()
  await expect(page.getByTestId('drc-summary')).toContainText(/\d+ errors?/, { timeout: 10_000 })
  await expect(page.getByTestId('drc-violations')).toContainText('MET.W.1')
  await page.getByTestId('drc-violations').getByRole('button').first().click() // zooms to it
  await expect(page.getByTestId('drc-violations').getByRole('button').first()).toHaveClass(/on/)

  // changing the layout drops the result: the markers would no longer match
  await drag(page, [400, 400], [440, 440])
  await expect(page.getByTestId('drc-summary')).toHaveCount(0)
  await expect(page.getByTestId('drc-violations')).toHaveCount(0)
})

test('DRC: a layer the rules do not touch is clean, and there is nothing to edit', async ({ page }) => {
  await addLayer(page, 100, 'Note')
  await useQpdk(page)
  await page.getByRole('button', { name: /Rectangle/ }).click()
  await drag(page, [150, 150], [330, 330])
  await page.getByRole('button', { name: 'Run DRC' }).click()
  // no QPDK rule looks at layer 100, so the rules that need metal are skipped, not counted as checked: the panel says which layer each waits for
  await expect(page.getByTestId('drc-summary')).toContainText(/Clean: \d+ rules? checked, \d+ skipped/, { timeout: 10_000 })
  await expect(page.getByTestId('drc-violations')).toHaveCount(0)
  await expect(page.getByTestId('drc-waiting')).toContainText(/\d+ rules not checked/)
  await expect(page.getByTestId('drc-waiting')).toContainText('no shapes on M1_METAL (1/0)')
  await expect(page.getByRole('region', { name: 'Design rule check' }).locator('input, select, textarea')).toHaveCount(0)
})

test('layer metadata is saved with the file (.gds4fab.json) and a KLayout .lyp is written', async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdsfab-'))
  const target = path.join(dir, 'chip.gds')
  await page.route('**/api/gdsfab/pick-save', (route) => route.fulfill({ json: { path: target } }))
  await addLayer(page, 1, 'Metal')
  await layerRow(page, '1/0').locator('.gf-layer-name').click()
  const meta = page.getByTestId('layer-meta')
  await meta.getByLabel('Material').fill('Nb')
  await meta.getByLabel('Thickness (um)').fill('0.2')
  await meta.getByRole('button', { name: '+ property' }).click()
  await meta.getByLabel('Property 1 key').fill('etch')
  await meta.getByLabel('Property 1 value').fill('dry')
  await meta.getByRole('button', { name: 'Save metadata' }).click()
  await expect(page.getByText('Saved the metadata of layer 1/0')).toBeVisible()
  await page.getByRole('button', { name: /Save as/ }).click()
  await expect(page.getByTestId('gds-file')).toContainText('chip.gds')
  expect(fs.existsSync(target)).toBe(true)
  const side = JSON.parse(fs.readFileSync(`${target}.gds4fab.json`, 'utf8'))
  expect(side.layers['1/0']).toMatchObject({ name: 'Metal', material: 'Nb', thickness: 0.2, extra: { etch: 'dry' } })
  expect(fs.readFileSync(path.join(dir, 'chip.lyp'), 'utf8')).toContain('<name>Metal</name>')
})
