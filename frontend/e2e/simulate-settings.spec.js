// Simulate page: SIMULATION SETTINGS (the tabbed panel under the viewer).
//
// HOW IT WORKS
//  * Tabs: "Model & GDS" (shared by every simulation: AEDT project, GDS export,
//    substrate, vacuum box, layer stack, junction values), then ONE simulation tab
//    ("Simulation", named "<sim> settings") with a "Simulation to build" dropdown
//    beside it - Maxwell 3D, Q3D, Q2D, HFSS Eigenmode, HFSS Driven Modal, HFSS
//    Driven Terminal - and "Build & results". Exactly ONE simulation is built per
//    Build: the one picked in the dropdown (Q3D by default), whose settings the
//    simulation tab shows; the Build button is named after it. An option of a
//    simulation with problems says so, e.g. "HFSS Eigenmode (1 problem)".
//  * Clicking the open tab collapses the panel; the chevron button shows/hides it.
//  * Every field is validated as you type (required, numeric, min/max, whole
//    numbers, quantities with units like 10nH, cross-field rules such as "minimum
//    passes <= maximum passes"). A tab with problems shows a red count. Build,
//    Build & run and Delete AEDT are blocked by problems on the Model tab or on the
//    CHOSEN simulation's tab (others are ignored); Export GDS only by Model problems.
//    The button's tooltip names the blockers.
//  * Settings are kept per design script in localStorage
//    ("ansysSim.simSettings.v1:<script path>", {version, settings}); the open tab
//    and its collapsed state in "ansysSim.designViewer.v1".
//  * Per tab: Reset to defaults (confirms), Export settings as JSON, Import a JSON
//    file (merged over the defaults).
//  * Simulator switch: Ansys (Local or HPC) / Palace (Local or HPC): its own simulation
//    list; the types the backend cannot run yet keep their settings but cannot be built.
//  * Substrate: the material's properties are locked to its values; Edit unlocks
//    them, "Reset to material defaults" locks again; Custom is always editable.
//
// Serial, one shared page, settings reset before every test (resetSetup).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { answerDialog, flushPendingSettings, openSharedPage, openSimTab, resetSetup, storeThickness, viewer } from './setup-helpers.js'
import { simPicker } from './helpers.js'

test.describe.serial('simulation settings tabs', () => {
  test.describe.configure({ timeout: 90_000 }) // real backend; slow when the machine is busy
  test.use({ actionTimeout: 15_000 })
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

  const settingsKey = () => `ansysSim.simSettings.v1:${ctx.script}`
  const stored = async () => {
    await flushPendingSettings(page) // the page stores an edit a moment after it is made
    return JSON.parse(await page.evaluate((k) => localStorage.getItem(k), settingsKey()))
  }
  const group = (tabpanel, title) => tabpanel.getByRole('group', { name: title, exact: true })
  const buildButton = () => page.getByRole('button', { name: /^Build (Maxwell 3D|Q3D|Q2D|HFSS Eigenmode|HFSS Driven Modal|HFSS Driven Terminal)$/ })
  const runButton = () => page.getByRole('button', { name: /Build & run|Build & send to HPC/ })
  const exportGds = () => page.getByRole('button', { name: 'Export GDS' })
  // the settings panel's body (the Simulate page's Setup subtab is a tabpanel too)
  const settingsBody = () => page.locator('section.sim-settings').getByRole('tabpanel')

  test('tabs: shared Model & GDS, one simulation tab with the Ansys simulations in its dropdown, and Build & results; Q3D is the one built by default', async () => {
    const tabs = page.getByRole('tablist', { name: 'Simulation settings' }).getByRole('tab')
    await expect(tabs).toHaveText(['Model & GDS', 'Simulation', 'Build & results'])
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
    await expect(simPicker(page).locator('option')).toHaveText(['Maxwell 3D', 'Q3D', 'Q2D', 'HFSS Eigenmode', 'HFSS Driven Modal', 'HFSS Driven Terminal'])
    await expect(simPicker(page)).toHaveValue('q3d')
    await expect(page.getByRole('tab', { name: 'Q3D settings', exact: true })).toBeVisible()
    await expect(buildButton()).toHaveText('Build Q3D')
    await expect(page.getByRole('tabpanel', { name: 'Model & GDS' })).toContainText('Shared by all simulations')
  })

  test('choosing another simulation in the dropdown opens its settings, renames the Build button and is stored', async () => {
    await openSimTab(page, 'Model & GDS')
    await simPicker(page).selectOption('eigenmode')
    // picking a simulation opens its settings
    const eigTab = page.getByRole('tab', { name: 'HFSS Eigenmode settings', exact: true })
    await expect(eigTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tabpanel', { name: 'HFSS Eigenmode', exact: true }).getByLabel('Design name')).toHaveValue('HFSS_Eigenmode')
    await expect(buildButton()).toHaveText('Build HFSS Eigenmode')
    await expect.poll(async () => (await stored()).settings.model.build_sim).toBe('eigenmode')
    const q = await openSimTab(page, 'Q3D')
    await expect(q.getByLabel('Design name')).toHaveValue('Q3D')
    await expect(buildButton()).toHaveText('Build Q3D')
    await expect(page.getByRole('tab', { name: 'HFSS Eigenmode settings' })).toHaveCount(0)
    await expect.poll(async () => (await stored()).settings.model.build_sim).toBe('q3d')
  })

  test('clicking the open tab collapses the panel; the chevron and any tab show it again', async () => {
    await expect(settingsBody()).toBeVisible()
    await page.getByRole('tab', { name: /^Model & GDS/ }).click()
    await expect(settingsBody()).toHaveCount(0)
    await expect(page.getByRole('tab', { name: /^Model & GDS/ })).toHaveAttribute('aria-selected', 'false')
    await page.getByRole('button', { name: 'Show simulation settings' }).click()
    await expect(page.getByRole('tabpanel', { name: 'Model & GDS' })).toBeVisible()
    await page.getByRole('button', { name: 'Hide simulation settings' }).click()
    await expect(settingsBody()).toHaveCount(0)
    await page.getByRole('tab', { name: 'Q3D settings', exact: true }).click()
    await expect(page.getByRole('tabpanel', { name: 'Q3D' })).toBeVisible()
  })

  test('Model & GDS defaults: project named after the script, TOP cell, ground as metal, junction layer 11, silicon with no thickness (the user’s), 1000 um vacuum', async () => {
    await flushPendingSettings(page) // else the page would store its settings again over the cleared ones when it reloads
    await page.evaluate(() => localStorage.clear()) // nothing typed yet
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    // The panel opens on Model & GDS; with no thickness typed, the tab's name carries its problem count.
    const model = page.getByRole('tabpanel', { name: 'Model & GDS' })
    await expect(model).toBeVisible()
    await expect(model.getByLabel('Project name')).toHaveValue('e2e_design')
    await expect(model.getByLabel('Top cell name')).toHaveValue('TOP')
    await expect(model.getByLabel('Write ground plane as metal')).toBeChecked()
    await expect(model.getByLabel('Junction GDS layer')).toHaveValue('11')
    await expect(group(model, 'Substrate').getByLabel('Material')).toHaveValue('silicon')
    await expect(group(model, 'Substrate').getByLabel('Thickness')).toHaveValue('') // the user's: no thickness of the app's own
    await expect(model.getByLabel('Include vacuum box')).toBeChecked()
    await expect(model.getByLabel('Above chip top surface')).toHaveValue('1000')
    await expect(model.getByLabel('Below substrate bottom')).toHaveValue('1000')
    await expect(model.getByLabel('Margin in x')).toHaveValue('0')
    await expect(model.getByLabel('Margin in y')).toHaveValue('0')
    // Unticking it hides the box sizes (the box is then not drawn; Palace needs it).
    await model.getByLabel('Include vacuum box').uncheck()
    await expect(model.getByLabel('Above chip top surface')).toHaveCount(0)
    await model.getByLabel('Include vacuum box').check()
    await expect(model.getByLabel('Above chip top surface')).toHaveValue('1000')
    // The layer stack has one row per GDS layer of the design (layer 1): imported, 3D solid of the user's thickness, PEC.
    const layers = group(model, 'Layer stack')
    await expect(layers.getByRole('row')).toHaveCount(2) // header + layer 1
    await expect(layers.getByLabel('Name')).toHaveValue('metal_L1')
    await expect(layers.getByLabel('Model as')).toHaveValue('solid')
    await expect(layers.getByLabel('Thickness')).toHaveValue('')
    await expect(layers.getByLabel('Material')).toHaveValue('pec')
    await expect(layers.getByLabel('Import')).toBeChecked()
    // No junction drawn: the junction values table is replaced by the drawing hint.
    await expect(group(model, 'Josephson junctions')).toContainText('Use the Junction tool (J)')
  })

  test('required and numeric fields are validated; the tab shows a problem count and Build / Export GDS are blocked with a tooltip', async () => {
    const model = await openSimTab(page, 'Model & GDS')
    await model.getByLabel('Top cell name').fill('')
    await expect(model).toContainText('Required')
    await expect(page.getByRole('tab', { name: /^Model & GDS/ }).getByLabel('1 problem')).toBeVisible()
    await expect(exportGds()).toBeDisabled()
    await expect(exportGds()).toHaveAttribute('title', 'Fix the Model & GDS problems first')
    await expect(buildButton()).toBeDisabled()
    await expect(buildButton()).toHaveAttribute('title', 'Model & GDS has 1 problem')
    await expect(runButton()).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Delete AEDT' })).toBeDisabled()

    const layer = model.getByLabel('Junction GDS layer')
    for (const [value, message] of [['-1', 'Min 0'], ['70000', 'Max 65535'], ['1.5', 'Whole number']]) {
      await layer.fill(value)
      await expect(model).toContainText(message)
    }
    await model.getByLabel('Top cell name').fill('TOP')
    await layer.fill('100')
    await expect(page.getByLabel('1 problem')).toHaveCount(0)
    await expect(buildButton()).toBeEnabled()
    await expect(exportGds()).toBeEnabled()
  })

  test('only problems on the Model tab and the CHOSEN simulation block a build', async () => {
    const eig = await openSimTab(page, 'HFSS Eigenmode')
    await eig.getByLabel('Number of modes').fill('0')
    await expect(eig).toContainText('Min 1')
    // Eigenmode is the one built now: its problem blocks the build and is counted on the simulation tab
    await expect(buildButton()).toBeDisabled()
    await expect(buildButton()).toHaveAttribute('title', 'HFSS Eigenmode has 1 problem')
    await expect(page.getByRole('tab', { name: 'HFSS Eigenmode settings' }).getByLabel('1 problem')).toBeVisible()
    // Q3D picked instead: the Eigenmode problem is ignored, but its option still says so
    await openSimTab(page, 'Q3D')
    await expect(buildButton()).toBeEnabled()
    await expect(page.getByRole('tab', { name: 'Q3D settings' }).getByLabel('1 problem')).toHaveCount(0)
    await expect(simPicker(page).locator('option[value="eigenmode"]')).toHaveText('HFSS Eigenmode (1 problem)')
    const again = await openSimTab(page, 'HFSS Eigenmode')
    await expect(buildButton()).toBeDisabled()
    await again.getByLabel('Number of modes').fill('4')
    await expect(buildButton()).toBeEnabled()
    await expect(simPicker(page).locator('option[value="eigenmode"]')).toHaveText('HFSS Eigenmode')
  })

  test('cross-field rule: minimum passes may not exceed maximum passes', async () => {
    const q3d = await openSimTab(page, 'Q3D')
    await q3d.getByLabel('Minimum passes', { exact: true }).fill('60')
    await expect(q3d).toContainText('More than maximum passes')
    await q3d.getByLabel('Minimum passes', { exact: true }).fill('2')
    await expect(q3d).not.toContainText('More than maximum passes')
    await q3d.getByLabel('Maximum passes').fill('101')
    await expect(q3d).toContainText('Max 100')
  })

  test('conditional fields: the Maxwell transient setup and the pyEPR truncations appear only when relevant', async () => {
    const mw = await openSimTab(page, 'Maxwell 3D')
    await expect(group(mw, 'Adaptive setup')).toBeVisible()
    await expect(group(mw, 'Transient setup')).toHaveCount(0)
    await mw.getByLabel('Solution type').selectOption('Transient')
    await expect(group(mw, 'Transient setup')).toBeVisible()
    await expect(group(mw, 'Adaptive setup')).toHaveCount(0)

    const eig = await openSimTab(page, 'HFSS Eigenmode')
    await expect(eig.getByLabel('Cosine truncation')).toHaveValue('8')
    await eig.getByLabel('Run EPR analysis after solve').uncheck()
    await expect(eig.getByLabel('Cosine truncation')).toHaveCount(0)
  })

  test('substrate: properties are locked to the material; Edit unlocks, Reset locks again, Custom is always editable', async () => {
    const model = await openSimTab(page, 'Model & GDS')
    const sub = group(model, 'Substrate')
    const eps = sub.getByLabel('Relative permittivity εr')
    await expect(eps).toHaveValue('11.45')
    await expect(eps).toHaveAttribute('readonly', '')
    await sub.getByLabel('Material').selectOption('sapphire')
    await expect(eps).toHaveValue('10')
    await sub.getByRole('button', { name: 'Edit' }).click()
    await expect(eps).not.toHaveAttribute('readonly', '')
    await eps.fill('9.9')
    await expect(eps).toHaveValue('9.9')
    await sub.getByRole('button', { name: 'Reset to material defaults' }).click()
    await expect(eps).toHaveValue('10')
    await sub.getByLabel('Material').selectOption('custom')
    await expect(sub).toContainText('editable (custom material)')
    await expect(eps).not.toHaveAttribute('readonly', '')
  })

  test('layer stack: a layer can be excluded or renamed; an empty name is an error', async () => {
    const model = await openSimTab(page, 'Model & GDS')
    const layers = group(model, 'Layer stack')
    await layers.getByLabel('Name').fill('')
    // Errors inside table cells are flagged on the cell (aria-invalid, message as tooltip) and counted on the tab.
    await expect(layers.getByLabel('Name')).toHaveAttribute('aria-invalid', 'true')
    await expect(layers.getByLabel('Name')).toHaveAttribute('title', 'Required')
    await expect(page.getByRole('tab', { name: /^Model & GDS/ }).getByLabel('1 problem')).toBeVisible()
    await layers.getByLabel('Name').fill('ground_and_metal')
    await layers.getByLabel('Import').uncheck()
    const row = (await stored()).settings.model.layers[0]
    expect(row).toMatchObject({ key: '1', name: 'ground_and_metal', include: false })
  })

  test('driven modal sweeps: one sweep to start; the point budget, order and duplicate names are checked', async () => {
    const dm = await openSimTab(page, 'HFSS Driven Modal')
    const sweeps = group(dm, 'Frequency sweeps')
    await expect(sweeps.getByRole('row')).toHaveCount(2) // header + Sweep1
    await expect(sweeps).toContainText('401 of 25,000 points used')
    await sweeps.getByRole('button', { name: 'Add sweep' }).click()
    await expect(sweeps.getByRole('row')).toHaveCount(3)
    await expect(sweeps).toContainText('802 of 25,000 points used')

    // Names must differ.
    await sweeps.getByLabel('Name').nth(1).fill('Sweep1')
    await expect(sweeps.getByLabel('Name').nth(1)).toHaveAttribute('title', 'Duplicate name')
    await sweeps.getByLabel('Name').nth(1).fill('Sweep2')
    // Stop must be above start.
    await sweeps.getByLabel('Stop').nth(0).fill('3')
    await expect(sweeps.getByLabel('Stop').nth(0)).toHaveAttribute('title', 'Must be above start')
    await sweeps.getByLabel('Stop').nth(0).fill('8')
    // At most 25,000 points across all sweeps.
    await sweeps.getByLabel('Points').nth(1).fill('25000')
    await expect(sweeps).toContainText('25,401 points in total - at most 25,000 across all sweeps')
    await sweeps.getByRole('button', { name: 'Remove Sweep2' }).click()
    await expect(sweeps).not.toContainText('at most 25,000')
    // "Save fields" only applies to non-interpolating sweeps.
    await expect(sweeps.getByLabel('Save fields')).toHaveCount(0)
    await sweeps.getByLabel('Type').selectOption('Discrete')
    await expect(sweeps.getByLabel('Save fields')).toBeVisible()
  })

  test('driven modal: "Junction port impedance at" is blank (= the solution frequency) until set, and is remembered', async () => {
    const dm = await openSimTab(page, 'HFSS Driven Modal')
    const f = dm.getByLabel('Junction port impedance at')
    await expect(f).toHaveValue('')
    await expect(f).toHaveAttribute('placeholder', 'Blank = the solution frequency')
    await f.fill('4.5')
    expect(String((await stored()).settings.drivenmodal.junction_freq)).toBe('4.5') // may be stored as text; the backend reads either
    await f.fill('')
    await expect(f).toHaveValue('') // cleared again: back to the solution frequency
  })

  test('driven modal ports by coordinates: added with default values, duplicates flagged; a port with a negative width is an error', async () => {
    const dm = await openSimTab(page, 'HFSS Driven Modal')
    const ports = group(dm, 'Ports')
    await expect(ports).toContainText('None. Draw ports in the viewer with the Port tool (P)')
    await ports.getByRole('button', { name: 'Add port' }).click()
    await ports.getByRole('button', { name: 'Add port' }).click()
    await expect(ports.getByLabel('Name').nth(0)).toHaveValue('Port1')
    await expect(ports.getByLabel('Name').nth(1)).toHaveValue('Port2')
    await expect(ports.getByLabel('Trace width').first()).toHaveValue('10')
    await expect(ports.getByLabel('Gap').first()).toHaveValue('6')
    await expect(ports.getByLabel('Impedance').first()).toHaveValue('50')
    await ports.getByLabel('Name').nth(1).fill('Port1')
    await expect(ports.getByLabel('Name').nth(1)).toHaveAttribute('title', 'Duplicate name')
    await ports.getByLabel('Name').nth(1).fill('Port2')
    await ports.getByLabel('Trace width').first().fill('-4')
    await expect(ports.getByLabel('Trace width').first()).toHaveAttribute('title', 'Min 0')
  })

  test('changed settings are kept in localStorage per script (versioned) and survive a page reload', async () => {
    const q3d = await openSimTab(page, 'Q3D')
    await q3d.getByLabel('Design name').fill('MyQ3D')
    await q3d.getByLabel('Maximum passes').fill('20')
    await expect.poll(async () => (await stored()).settings.q3d.design_name).toBe('MyQ3D')
    expect((await stored()).version).toBe(1)
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    const again = await openSimTab(page, 'Q3D')
    await expect(again.getByLabel('Design name')).toHaveValue('MyQ3D')
    await expect(again.getByLabel('Maximum passes')).toHaveValue('20')
  })

  test('the open tab and the collapsed state are remembered across a reload', async () => {
    await openSimTab(page, 'HFSS Eigenmode')
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(page.getByRole('tab', { name: 'HFSS Eigenmode settings', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(simPicker(page)).toHaveValue('eigenmode')
    await page.getByRole('button', { name: 'Hide simulation settings' }).click()
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Show simulation settings' })).toBeVisible()
    await expect(settingsBody()).toHaveCount(0)
  })

  test('unreadable stored settings fall back to the defaults', async () => {
    await flushPendingSettings(page)
    await page.evaluate(([key]) => localStorage.setItem(key, '{not json'), [settingsKey()])
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    const q3d = await openSimTab(page, 'Q3D')
    await expect(q3d.getByLabel('Maximum passes')).toHaveValue('10')
  })

  test('Reset restores only the current tab\'s defaults, after a confirmation', async () => {
    const q3d = await openSimTab(page, 'Q3D')
    await q3d.getByLabel('Design name').fill('Changed')
    const eig = await openSimTab(page, 'HFSS Eigenmode')
    await eig.getByLabel('Design name').fill('EigChanged')
    let dlg = answerDialog(page, false)
    await page.getByRole('button', { name: 'Reset HFSS Eigenmode to defaults' }).click()
    await expect.poll(() => dlg.message).toContain('Reset all HFSS Eigenmode settings to their defaults?')
    await expect(eig.getByLabel('Design name')).toHaveValue('EigChanged') // canceled
    dlg = answerDialog(page, true)
    await page.getByRole('button', { name: 'Reset HFSS Eigenmode to defaults' }).click()
    await expect(eig.getByLabel('Design name')).toHaveValue('HFSS_Eigenmode')
    const q = await openSimTab(page, 'Q3D')
    await expect(q.getByLabel('Design name')).toHaveValue('Changed') // other tabs untouched
  })

  test('Export downloads <project>_sim_settings.json (version, script path, normalized settings); Import merges a file back', async () => {
    const q3d = await openSimTab(page, 'Q3D')
    await q3d.getByLabel('Design name').fill('Exported')
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export settings (JSON)' }).click(),
    ])
    expect(download.suggestedFilename()).toBe('e2e_design_sim_settings.json')
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sim-e2e-dl-')), download.suggestedFilename())
    await download.saveAs(file)
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(payload.version).toBe(1)
    expect(payload.script_path).toBe(ctx.script)
    expect(payload.settings.q3d).toMatchObject({ design_name: 'Exported', enabled: true, max_passes: 10 }) // numbers are numbers
    expect(payload.settings.eigenmode.enabled).toBe(false) // only the chosen simulation is enabled

    await q3d.getByLabel('Design name').fill('Scribbled')
    await page.locator('input[type=file]').setInputFiles(file)
    await expect(page.getByText('Imported settings from e2e_design_sim_settings.json.')).toBeVisible()
    await expect(q3d.getByLabel('Design name')).toHaveValue('Exported')
  })

  test('Import accepts a bare settings object or a versioned export, and refuses a file that is not JSON', async () => {
    const q3d = await openSimTab(page, 'Q3D')
    await page.locator('input[type=file]').setInputFiles({
      name: 'bare.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ q3d: { design_name: 'FromBare', max_passes: 12 } })),
    })
    await expect(page.getByText('Imported settings from bare.json.')).toBeVisible()
    await expect(q3d.getByLabel('Design name')).toHaveValue('FromBare')
    await expect(q3d.getByLabel('Maximum passes')).toHaveValue('12')

    // A versioned export is read by its settings.
    await page.locator('input[type=file]').setInputFiles({
      name: 'export.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ version: 1, settings: { model: { substrate_thickness: 500 } } })),
    })
    await expect(page.getByText('Imported settings from export.json.')).toBeVisible()
    const model = await openSimTab(page, 'Model & GDS')
    await expect(group(model, 'Substrate').getByLabel('Thickness')).toHaveValue('500')
    // An import replaces the current settings (merged over the defaults, not over what was there):
    await expect((await openSimTab(page, 'Q3D')).getByLabel('Design name')).toHaveValue('Q3D')

    // Import the bare file again, so the next check has a value to keep.
    await page.locator('input[type=file]').setInputFiles({ name: 'bare.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ q3d: { design_name: 'FromBare' } })) })
    await expect(q3d.getByLabel('Design name')).toHaveValue('FromBare')
    // A file that is not JSON changes nothing.
    await page.locator('input[type=file]').setInputFiles({ name: 'bad.json', mimeType: 'application/json', buffer: Buffer.from('nope') })
    await expect(page.getByText(/Could not read bad\.json/)).toBeVisible()
    await expect(q3d.getByLabel('Design name')).toHaveValue('FromBare') // unchanged
  })

  test('Palace: its own simulations in the dropdown, types that cannot run yet cannot be built; switching back to Ansys restores the Ansys ones', async () => {
    const sim = page.getByRole('group', { name: 'Simulator' })
    const runOn = page.getByRole('group', { name: 'Run on' })
    await sim.getByRole('button', { name: 'Palace' }).click()
    const tabs = page.getByRole('tablist', { name: 'Simulation settings' }).getByRole('tab')
    await expect(tabs).toHaveText(['Model & GDS', 'Simulation', 'Build & results'])
    await expect(simPicker(page).locator('option')).toHaveText(['Electrostatic', 'Magnetostatic', 'Eigenmode', 'Driven', 'Transient', 'Mode analysis'])
    await expect(runOn.getByRole('button', { name: 'Local' })).toBeEnabled() // Palace runs here or on the HPC
    const driven = await openSimTab(page, 'Driven')
    await expect(driven).not.toContainText('cannot be run yet')
    const transient = await openSimTab(page, 'Transient')
    await expect(transient).toContainText(/cannot be run yet - only .* can/)
    await runOn.getByRole('button', { name: 'HPC' }).click()
    await expect(page.getByRole('button', { name: 'Build & send to HPC' })).toBeDisabled()
    // The shared Model & GDS tab still works.
    await expect(page.getByRole('button', { name: 'Export GDS' })).toBeEnabled()
    await sim.getByRole('button', { name: 'Ansys' }).click()
    await expect(tabs).toHaveText(['Model & GDS', 'Simulation', 'Build & results'])
    await expect(simPicker(page).locator('option')).toHaveText(['Maxwell 3D', 'Q3D', 'Q2D', 'HFSS Eigenmode', 'HFSS Driven Modal', 'HFSS Driven Terminal'])
  })

  test('Run on HPC turns "Build & run" into "Build & send to HPC"', async () => {
    await expect(page.getByRole('button', { name: 'Build & run' })).toBeVisible()
    await page.getByRole('group', { name: 'Run on' }).getByRole('button', { name: 'HPC' }).click()
    await expect(page.getByRole('button', { name: 'Build & send to HPC' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Build & run' })).toHaveCount(0)
    await page.getByRole('group', { name: 'Run on' }).getByRole('button', { name: 'Local' }).click()
    await expect(page.getByRole('button', { name: 'Build & run' })).toBeVisible()
  })
})
