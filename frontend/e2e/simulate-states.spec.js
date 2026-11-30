// Simulate page: SAVED STATES ("Saved states (n)" panel, top of the side column).
//
// HOW IT WORKS
//  * A saved state is a named snapshot of the design AS SET UP for a simulation -
//    the geometry with every edit (ground merges, junction wires, open ends,
//    fine-mesh rules, ports, the simulation region) - together with the
//    simulation settings the browser holds for that script (all tabs).
//  * Save: type a name and press Save (with no name it asks for one and saves nothing). The list
//    (newest first) shows each state's name, when it was saved, and what it holds
//    ("q3d - 2 mesh rules - 1 JJ wire - 1 open end - 1 port - region").
//  * Load (asks for confirmation, listing the edits it replaces) restores the
//    snapshot EXACTLY - the design edits in the backend and the simulation settings
//    in the browser - even when the script has changed since (the state is flagged
//    "script changed" and the confirmation says you get the geometry as it was).
//  * Delete asks for confirmation and removes the state's file.
//  * States live next to the script (<script folder>/.sim_states/<script>/), NOT in
//    the app's cache: Close and Clear saved data never remove them, and a fresh page
//    load lists them again.
//
// Serial, one shared page; every test starts with no edits and no states.
import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import {
  answerDialog, backendState, openSharedPage, openSimTab, resetSetup, seedSetup, setupSnapshot, viewer,
} from './setup-helpers.js'

test.describe.serial('saved states', () => {
  test.describe.configure({ timeout: 120_000 }) // real backend; slow when the machine is busy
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

  const panel = () => page.locator('section.states-panel')
  const items = () => panel().locator('li.states-item')
  const nameBox = () => panel().getByLabel('State name')
  const listed = async () => (await page.request.get('/api/design/states')).json()

  async function save(name) {
    // Count what the backend holds, and wait for the list to show it: after a page reload (seedSetup) the list is
    // fetched once the design has loaded, so for a moment it shows none.
    const before = (await listed()).length
    await expect(items()).toHaveCount(before)
    await nameBox().fill(name)
    await panel().getByRole('button', { name: 'Save' }).click()
    await expect(items()).toHaveCount(before + 1) // (names may repeat, so count rather than look the name up)
    await expect(items().filter({ hasText: name })).not.toHaveCount(0)
  }

  // The Q3D "Maximum passes" setting (default 10) is our probe for the simulation settings.
  async function setMaxPasses(value) {
    const tab = await openSimTab(page, 'Q3D')
    const f = tab.getByLabel('Maximum passes', { exact: true })
    await f.fill(String(value))
    await f.blur()
    await expect(f).toHaveValue(String(value))
  }
  async function maxPasses() {
    const tab = await openSimTab(page, 'Q3D')
    return tab.getByLabel('Maximum passes', { exact: true })
  }

  test('starts empty with an explanatory hint; Save needs a name', async () => {
    await expect(panel()).toContainText('Saved states (0)')
    await expect(panel()).toContainText('States are kept next to the script')
    // Save is not grayed out: without a name (or only blanks) it says to type one, and saves nothing.
    const saveBtn = panel().getByRole('button', { name: 'Save' })
    await expect(saveBtn).toBeEnabled()
    for (const typed of ['', '   ']) {
      await nameBox().fill(typed)
      const dlg = answerDialog(page, true)
      await saveBtn.click()
      await expect.poll(() => dlg.message).toContain('Type a name for this state')
    }
    await expect(items()).toHaveCount(0)
    expect(await listed()).toHaveLength(0)
    await nameBox().fill('First')
    await expect(saveBtn).toBeEnabled()
  })

  test('Save lists the state with what it holds, clears the name box, and writes a file next to the script', async () => {
    await seedSetup(page)
    await nameBox().fill('Q3D - fine claw mesh')
    await panel().getByRole('button', { name: 'Save' }).click()
    const item = items().filter({ hasText: 'Q3D - fine claw mesh' })
    await expect(item).toBeVisible()
    await expect(nameBox()).toHaveValue('')
    await expect(panel()).toContainText('Saved states (1)')
    await expect(item).toContainText('q3d') // the simulation that would be built
    await expect(item).toContainText('2 mesh rules')
    await expect(item).toContainText('1 JJ wire')
    await expect(item).toContainText('1 open end')
    await expect(item).toContainText('1 port')
    await expect(item).toContainText('region')
    await expect(item).not.toContainText('script changed')
    const dir = path.join(path.dirname(ctx.script), '.sim_states', 'e2e_design')
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.json'))).toHaveLength(1)
  })

  test('Load restores the design edits exactly after they were wiped', async () => {
    await seedSetup(page)
    const before = await setupSnapshot(page)
    expect(before.ports).toHaveLength(1)
    await save('Full setup')
    await resetSetup(page, { keepStates: true, keepSettings: true })
    expect((await setupSnapshot(page)).ports).toEqual([])
    expect((await setupSnapshot(page)).region).toBeNull()

    const dlg = answerDialog(page, true)
    await items().filter({ hasText: 'Full setup' }).getByRole('button', { name: 'Load Full setup' }).click()
    await expect(page.locator('.banner-info')).toContainText('Loaded saved state "Full setup"')
    expect(dlg.message).toContain('Load the saved state "Full setup"?')
    expect(dlg.message).toContain('replaces the current design setup')
    expect(await setupSnapshot(page)).toEqual(before)
    // ... and the viewer shows it again (region: 2 components; the wire; the open end).
    await expect(page.locator('.toolbar-status')).toContainText('2 components')
    await expect(viewer(page).locator('.layer-jj .jj-wire')).toHaveCount(1)
    await expect(viewer(page).locator('.layer-open-ends polygon')).toHaveCount(1)
    await expect(viewer(page).locator('.layer-ports .port')).toHaveCount(1)
  })

  test('Load also restores the simulation settings of every tab', async () => {
    await setMaxPasses(33)
    await save('Passes 33')
    await setMaxPasses(44)
    answerDialog(page, true)
    await items().filter({ hasText: 'Passes 33' }).getByRole('button', { name: 'Load Passes 33' }).click()
    await expect(page.locator('.banner-info')).toContainText('Loaded saved state "Passes 33"')
    await expect(await maxPasses()).toHaveValue('33')
    // The settings the browser keeps for the script were replaced too.
    const stored = JSON.parse(await page.evaluate((k) => localStorage.getItem(k), `ansysSim.simSettings.v1:${ctx.script}`))
    expect(stored.settings.q3d.max_passes).toBe(33)
  })

  test('Load asks first: canceling keeps the current setup and settings', async () => {
    await seedSetup(page)
    await save('Keep me')
    await setMaxPasses(41)
    const dlg = answerDialog(page, false)
    await items().filter({ hasText: 'Keep me' }).getByRole('button', { name: 'Load Keep me' }).click()
    await expect.poll(() => dlg.message).toContain('Load the saved state "Keep me"?')
    // The confirmation lists what is replaced.
    expect(dlg.message).toContain('1 port(s)')
    expect(dlg.message).toContain('the simulation region')
    await expect(await maxPasses()).toHaveValue('41')
    expect((await setupSnapshot(page)).ports).toHaveLength(1)
    await expect(page.locator('.banner-info', { hasText: 'Keep me' })).toHaveCount(0) // nothing was loaded
  })

  test('two states can share a name; each keeps its own snapshot', async () => {
    await save('Twin')
    await seedSetup(page)
    await save('Twin')
    await expect(items().filter({ hasText: 'Twin' })).toHaveCount(2)
    const states = await listed()
    expect(new Set(states.map((s) => s.id)).size).toBe(2)
    expect(states.map((s) => s.summary.ports).sort()).toEqual([0, 1])
  })

  test('Delete asks first, then removes the state and its file', async () => {
    await save('Doomed')
    let dlg = answerDialog(page, false)
    await items().filter({ hasText: 'Doomed' }).getByRole('button', { name: 'Delete Doomed' }).click()
    await expect.poll(() => dlg.message).toContain('Delete the saved state "Doomed"?')
    await expect(items()).toHaveCount(1) // canceled

    dlg = answerDialog(page, true)
    await items().filter({ hasText: 'Doomed' }).getByRole('button', { name: 'Delete Doomed' }).click()
    await expect(items()).toHaveCount(0)
    await expect(panel()).toContainText('Saved states (0)')
    expect(await listed()).toEqual([])
  })

  test('a page reload lists the saved states again', async () => {
    await save('Persistent')
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(items().filter({ hasText: 'Persistent' })).toBeVisible()
  })

  test('states are not removed by "Clear saved data" (which reloads the script fresh and drops edits + settings)', async () => {
    await seedSetup(page)
    await setMaxPasses(37)
    await save('Survivor')
    const dlg = answerDialog(page, true)
    await page.getByRole('button', { name: 'Clear saved data' }).click()
    await expect.poll(() => dlg.message).toContain('Clear everything saved for e2e_design.py')
    expect(dlg.message).toContain('the simulation settings for this script')
    await expect(page.locator('.toolbar-status .status-ok')).toContainText('loaded in', { timeout: 120_000 })
    // (the status text can predate the clear: wait until the backend holds the fresh design again)
    await expect.poll(async () => (await backendState(page))?.design ?? null, { timeout: 120_000 }).not.toBeNull()
    expect((await setupSnapshot(page)).ports).toEqual([]) // edits gone
    await expect(await maxPasses()).toHaveValue('10') // settings back to the defaults
    await expect(items().filter({ hasText: 'Survivor' })).toBeVisible() // ... the state is still there
  })

  test('a state saved before the script changed is flagged, and still loads the geometry as it was', async () => {
    await seedSetup(page)
    const before = await setupSnapshot(page)
    await save('Old script')
    const original = fs.readFileSync(ctx.script, 'utf8')
    try {
      fs.writeFileSync(ctx.script, `${original}\n# edited after the state was saved\n`)
      await page.reload()
      await expect(viewer(page)).toBeVisible()
      const item = items().filter({ hasText: 'Old script' })
      await expect(item).toContainText('script changed')
      expect((await listed())[0].script_changed).toBe(true)

      await resetSetup(page, { keepStates: true, keepSettings: true })
      const dlg = answerDialog(page, true)
      await item.getByRole('button', { name: 'Load Old script' }).click()
      await expect(page.locator('.banner-info')).toContainText('the script has changed since it was saved')
      expect(dlg.message).toContain('The script has changed since it was saved')
      expect(await setupSnapshot(page)).toEqual(before)
    } finally {
      fs.writeFileSync(ctx.script, original)
    }
  })
})
