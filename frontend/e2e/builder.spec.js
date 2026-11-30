// Component builder (/design/builder) -> Design tab: the whole loop in a real browser against the REAL backend.
//
// What the feature is
//   Draw a component with the mouse (rectangle, dimension, pin), Save it - the backend writes the definition and generates a
//   Qiskit Metal class - then find it in the Design tab's Qiskit Metal library under Custom, place it, and drag the diamond
//   handle that the backend measured on its edge: that changes the component's parameter. Files go to scratch folders
//   (QUDES_SKETCH_DIR / QUDES_LAYOUT_DIR in playwright.config.js), never to the app's own folders.
//
// How the UI works
//   - Builder: tool column on the left, drawing grid in the middle, panels (Shape / Parameters / Constraints / Pins / Code)
//     on the right. Rectangles snap to a 5 um grid; the Dimension tool takes two corners and a chosen distance and makes a
//     constraint, which "Name it" turns into a parameter (an option of the generated class).
//   - Design tab: selecting a placed component measures its parameters in the background and draws purple diamonds on the
//     edges they move ("Handle <name>"). A component taken from the library follows the pointer until a click puts it down.
import { expect, test } from '@playwright/test'

const center = async (locator) => {
  const box = await locator.boundingBox()
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

test.describe('Component builder', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.removeItem('qudes.builder.draft.v1')
      localStorage.removeItem('qudes.layout.doc.v1')
    })
  })

  test('draws a pad, saves it, and its parameter can be dragged from a handle in the layout', async ({ page }) => {
    test.setTimeout(240_000)
    await page.goto('/design/builder')
    const tools = page.getByLabel('Tools')
    await expect(page.getByLabel('Component name')).toHaveValue('MyComponent')
    await page.getByLabel('Component name').fill('E2ePad')
    await page.getByLabel('Component name').press('Enter')

    // a rectangle, dragged on the grid
    await tools.getByRole('button', { name: /^Rectangle/ }).click()
    const canvas = page.getByRole('img', { name: 'Component sketch' })
    const box = await canvas.boundingBox()
    await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.4)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.65, { steps: 6 })
    await page.mouse.up()
    await expect(page.getByRole('region', { name: 'Shape shape1' })).toBeVisible()
    for (const p of ['p1', 'p2', 'p3', 'p4']) await expect(page.locator(`[data-vertex="${p}"]`)).toBeVisible()

    // the width of the bottom side becomes a parameter: Dimension tool, two corners, Horizontal, then name it
    await tools.getByRole('button', { name: /^Dimension/ }).click()
    for (const p of ['p1', 'p2']) {
      const c = await center(page.locator(`[data-vertex="${p}"]`))
      await page.mouse.click(c.x, c.y)
    }
    await page.getByRole('group', { name: 'Choose the dimension' }).getByRole('button', { name: 'Horizontal' }).click()
    await page.getByRole('button', { name: 'Name it' }).click()
    const nameDialog = page.getByRole('dialog')
    await nameDialog.getByLabel('Name for the parameter').fill('span')
    await nameDialog.getByRole('button', { name: 'Make parameter' }).click()
    await page.getByRole('tab', { name: 'Parameters' }).click()
    await expect(page.getByLabel('Value of span', { exact: true })).toHaveValue(/^\d/)
    const width = Number(await page.getByLabel('Value of span', { exact: true }).inputValue())
    expect(width).toBeGreaterThan(0)

    // a pin on the right edge, facing out
    await tools.getByRole('button', { name: /^Pin/ }).click()
    const p2 = await center(page.locator('[data-vertex="p2"]'))
    const p3 = await center(page.locator('[data-vertex="p3"]'))
    await page.mouse.click(p2.x, (p2.y + p3.y) / 2)
    await page.getByRole('tab', { name: 'Pins' }).click()
    await expect(page.getByLabel('Pin pin1 x')).toHaveValue('(p2x + p3x)/2')

    // save: the backend writes the Metal class (an E2ePad of an earlier run is replaced: Save asks first)
    page.once('dialog', (d) => d.accept())
    await page.getByRole('button', { name: /^Save( \*)?$/ }).click()
    await expect(page.getByText(/it is in the Design tab's Qiskit Metal library under/)).toBeVisible({ timeout: 30_000 })
    await page.getByRole('tab', { name: 'Code' }).click()
    await expect(page.locator('.bp-code')).toContainText('class E2ePad(QComponent):', { timeout: 15_000 })
    await expect(page.locator('.bp-code')).toContainText("default_options = Dict(span=")

    // the layout: Qiskit Metal tool, the component is there under Custom
    await page.getByRole('button', { name: 'Open the layout' }).click()
    await expect(page).toHaveURL(/\/design$/)
    await page.getByRole('radio', { name: 'Qiskit Metal' }).click()
    await page.getByRole('searchbox', { name: 'Search components' }).fill('E2ePad')
    await expect(page.getByText('Custom')).toBeVisible({ timeout: 90_000 })
    await page.getByRole('button', { name: /^\s*E2ePad$/ }).click()
    await expect(page.getByRole('region', { name: /^Properties of / })).toBeVisible()
    // a component taken from the library follows the pointer until a click on the canvas puts it down
    const layout = await page.getByRole('img', { name: 'Layout preview' }).boundingBox()
    await page.mouse.move(layout.x + layout.width / 2, layout.y + layout.height / 2)
    await page.mouse.click(layout.x + layout.width / 2, layout.y + layout.height / 2)

    // the handle on the edge the parameter moves (measured by the backend: first build boots the Metal engine)
    const handle = page.getByRole('button', { name: 'Handle span' }).first()
    await expect(handle).toBeVisible({ timeout: 120_000 })
    const before = await page.getByLabel('span', { exact: true }).inputValue()
    const h = await center(handle.locator('rect'))
    await page.mouse.move(h.x, h.y)
    await page.mouse.down()
    await page.mouse.move(h.x + 40, h.y, { steps: 8 })
    await expect(page.getByText(/^span \d/)).toBeVisible() // the new value, live
    await page.mouse.up()
    await expect(page.getByLabel('span', { exact: true })).not.toHaveValue(before, { timeout: 30_000 })
    expect(await page.getByLabel('span', { exact: true }).inputValue()).toMatch(/^\d+(\.\d+)?$/)
  })
})
