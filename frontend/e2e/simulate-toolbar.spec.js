// Simulate page: the viewer TOOLBAR - hover texts, the "?" tool help, and the
// Fine mesh button.
//
// HOW IT WORKS
//  * Tool buttons have SHORT hover texts (title): a name and the key, e.g.
//    "Junction (J)", "Open to ground (O)", "Ports (P)". Their accessible names
//    (aria-label: "Junctions", "Open end", "Ports", ...) are longer names than the hover texts.
//  * Junction, Open to ground, the Ports tool and the port sub-tools have custom
//    icons (svg with data-testid "tool-icon-<name>").
//  * The last toolbar button, "?" (accessible name "Tool help"), opens a dialog
//    that explains every tool (icon, name, key, a few sentences). It closes with
//    Esc, its close button or a click outside; while it is open the tool
//    shortcuts (J, O, ...) do nothing.
//  * "Fine-mesh selection" sits right after the Select tool. It is an action: it
//    stays disabled until something meshable is selected (Metal / Gap / Port).
//
// Fixture: e2e_design.py. Serial, one shared page.
// !! Run only against the isolated instance (see helpers.js).
import { expect, test } from '@playwright/test'
import { clickWorld, openSharedPage, resetSetup } from './setup-helpers.js'
import { tools } from './viewer-helpers.js'

test.describe.serial('viewer toolbar', () => {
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

  const dialog = () => page.getByRole('dialog', { name: 'Tool help' })
  const bar = () => tools(page)

  test('tool buttons have short hover texts and custom icons', async () => {
    const titles = {
      Junctions: 'Junction (J)',
      'Open end': 'Open to ground (O)',
      Ports: 'Ports (P)',
      'Cut chip': 'Cut chip (C)',
      'Tool help': 'Tool help',
    }
    for (const [name, title] of Object.entries(titles)) {
      await expect(bar().getByRole('button', { name, exact: true })).toHaveAttribute('title', title)
    }
    // The Fine mesh title is the hint of what it will do (here: nothing selected yet).
    await expect(bar().getByRole('button', { name: 'Fine-mesh selection', exact: true })).toHaveAttribute('title', /Select metal .* first/)
    await expect(bar().getByRole('button', { name: /^Measure/ })).toHaveAttribute('title', 'Measure (M)')
    for (const b of await bar().getByRole('button').all()) {
      if ((await b.getAttribute('aria-label')) === 'Fine-mesh selection') continue // its title is a hint sentence (what it will do / why disabled)
      expect(((await b.getAttribute('title')) || '').length).toBeLessThanOrEqual(40)
    }
    for (const [name, icon] of [
      ['Junctions', 'junction'],
      ['Open end', 'open-end'],
      ['Ports', 'port'],
      ['Fine-mesh selection', 'fine-mesh'],
    ]) {
      await expect(bar().getByRole('button', { name, exact: true }).getByTestId(`tool-icon-${icon}`)).toBeVisible()
    }
  })

  test('the port sub-tools have short titles and their own icons', async () => {
    await bar().getByRole('button', { name: 'Ports', exact: true }).click()
    const sub = {
      'Lumped port': ['Lumped port', 'lumped-port'],
      'Lumped port from a metal edge': ['Port from edge', 'edge-port'],
      'Wave port': ['Wave port', 'wave-port'],
    }
    for (const [name, [title, icon]] of Object.entries(sub)) {
      const b = bar().getByRole('button', { name, exact: true })
      await expect(b).toHaveAttribute('title', title)
      await expect(b.getByTestId(`tool-icon-${icon}`)).toBeVisible()
    }
  })

  test('the "?" button opens a dialog that lists every tool; Esc closes it', async () => {
    await expect(dialog()).toHaveCount(0)
    await bar().getByRole('button', { name: 'Tool help', exact: true }).click()
    await expect(dialog()).toBeVisible()
    const headings = await dialog().locator('h4').allTextContents() // name + key, e.g. "Junction J"
    for (const name of [
      'Select: Object', 'Select: Metal', 'Select: Gap', 'Select: Port', 'Fine mesh', 'Measure', 'Cut chip', 'Junction',
      'Open to ground', 'Ports', 'Lumped port (drawn line)', 'Port from edge', 'Wave port', 'Zoom, pan and fit',
    ]) {
      expect(headings.some((h) => h.startsWith(name)), name).toBe(true)
    }
    await expect(dialog()).toContainText('Fine mesh') // the open-end workflow ends with the Fine mesh button
    await page.keyboard.press('Escape')
    await expect(dialog()).toHaveCount(0)
  })

  test('the dialog also closes with its close button and with a click outside; shortcuts are paused while open', async () => {
    const help = bar().getByRole('button', { name: 'Tool help', exact: true })
    await help.click()
    await dialog().getByRole('button', { name: 'Close tool help' }).click()
    await expect(dialog()).toHaveCount(0)

    await help.click()
    await page.keyboard.press('j') // paused while open
    await expect(bar().getByRole('button', { name: 'Junctions', exact: true })).toHaveAttribute('aria-pressed', 'false')
    await page.mouse.click(900, 700) // on the drawing, outside the dialog
    await expect(dialog()).toHaveCount(0)

    await page.keyboard.press('j') // works again
    await expect(bar().getByRole('button', { name: 'Junctions', exact: true })).toHaveAttribute('aria-pressed', 'true')
  })

  test('Fine-mesh selection is disabled with nothing selected and does not change the tool', async () => {
    const fm = bar().getByRole('button', { name: 'Fine-mesh selection', exact: true })
    await expect(fm).toBeDisabled()
    await expect(bar().getByRole('button', { name: 'Select Object' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('the Select dropdown offers Object, Metal, Gap and Port; key 4 chooses Port', async () => {
    await bar().getByRole('button', { name: 'Choose what the select tool picks' }).click()
    await expect(page.getByRole('menuitemradio')).toHaveCount(4)
    await expect(page.getByRole('menuitemradio', { name: /Port/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('4')
    await expect(bar().getByRole('button', { name: 'Select Port' })).toHaveAttribute('aria-pressed', 'true')
  })

  test('Fine-mesh selection is enabled by a selection in every select kind (Object, Metal, Gap, Port) and disabled again when it is cleared', async () => {
    const fm = bar().getByRole('button', { name: 'Fine-mesh selection', exact: true })
    await page.locator('.component-list [data-name="Q1"]').click() // Object mode: whole component
    await expect(fm).toBeEnabled()
    await expect(fm).toHaveAttribute('title', /Fine mesh the selected metal/)
    await page.locator('.component-list [data-name="Q1"]').click() // deselect
    await expect(fm).toBeDisabled()

    await page.keyboard.press('2') // Metal: nothing picked yet, then a pad
    await expect(fm).toBeDisabled()
    await clickWorld(page, 0, 0.06)
    await expect(fm).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(fm).toBeDisabled()

    await page.keyboard.press('3') // Gap: Q1's pocket gap
    await clickWorld(page, 0, 0.2)
    await expect(fm).toBeEnabled()
    await expect(fm).toHaveAttribute('title', /Fine mesh the selected gaps/)
    await page.keyboard.press('Escape')
    await expect(fm).toBeDisabled()

    await page.keyboard.press('4') // Port: nothing to pick in this design yet -> stays disabled
    await expect(fm).toBeDisabled()
    await expect(fm).toHaveAttribute('title', /Select metal .* first/)
  })
})
