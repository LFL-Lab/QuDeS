// Mesh page: make the Palace mesh of the loaded design here (Meshwell, in the mesh environment) and look at it.
//
// HOW IT WORKS (UI)
//  * The Mesh subtab of Simulate. It takes the Mesh settings the Simulate page stored for the loaded design (its own
//    "Mesh" settings tab, independent of the solver) and the fine-mesh rules of the Design page. "Generate mesh" runs Meshwell in the
//    background (log under "Log"); the mesh stays in the <project>_mesh folder, and is sent with the bundle while the
//    design and the mesh settings do not change.
//  * "Show": a checkbox per mesh group - the volumes (substrate, vacuum), the conductors (ground, one per net) with their
//    refinement pieces (under the arrow that expands a conductor), the gap refinement, the ports and junctions, the interfaces. Presets: Everything,
//    Metal only, "Metal layer (top view)", "All except substrate and vacuum"; "only" next to a group shows just that one.
//  * "View": Solid + mesh / Mesh only / Solid only, a height stretch (the chip is thin), and a section: X / Y / Z plane
//    with a position slider; the volumes that are on are cut open and show their mesh in the plane, everything beyond the
//    plane is hidden ("Keep the other side" flips it).
//  * The picture is a WebGL canvas (three.js): drag rotates, wheel zooms, right-drag pans.
//
// Needs tools/mesh_env (uv sync --project tools/mesh_env). !! Run only against the isolated instance (see helpers.js).
import fs from 'node:fs'
import { expect, test } from '@playwright/test'
import { flushPendingSettings, openSharedPage, resetSetup, storeThickness } from './setup-helpers.js'

test.describe.serial('mesh page', () => {
  test.describe.configure({ timeout: 240_000 })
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

  const box = (name) => page.getByRole('checkbox', { name, exact: true })
  const key = () => `ansysSim.simSettings.v1:${ctx.script}`
  // Palace electrostatic, and the Mesh page's own settings with coarse element sizes, so that meshing takes seconds.
  async function seed() {
    await storeThickness(page, ctx.script) // the substrate and metal thicknesses are the user's: typed before meshing
    await flushPendingSettings(page)
    await page.evaluate((k) => {
      const raw = JSON.parse(localStorage.getItem(k))
      raw.settings.model.palace_sim = 'palace_electrostatic'
      raw.settings.mesh = { ...raw.settings.mesh, mesh_min_um: 200, mesh_max_um: 1500 }
      localStorage.setItem(k, JSON.stringify(raw))
    }, key())
  }
  // How many pixels of the WebGL canvas are painted (the canvas keeps its drawing buffer).
  const painted = () =>
    page.evaluate(() => {
      const c = document.querySelector('.mesh-scene canvas')
      const gl = c.getContext('webgl2') || c.getContext('webgl')
      if (!gl) return -1
      const px = new Uint8Array(c.width * c.height * 4)
      gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px)
      let n = 0
      for (let i = 3; i < px.length; i += 4) if (px[i] > 0) n++
      return n
    })

  test('Generate makes the mesh, lists its groups and draws it', async () => {
    await resetSetup(page)
    await seed()
    await page.getByRole('link', { name: 'Simulate', exact: true }).click()
    await page.getByRole('tab', { name: 'Mesh' }).click()
    await expect(page.getByRole('heading', { name: 'Mesh', level: 1 })).toBeVisible()
    await expect(page.getByText('No mesh yet')).toBeVisible()
    await page.getByRole('button', { name: 'Generate mesh' }).click()
    await expect(page.getByTestId('mesh-stats')).toContainText('tetrahedra', { timeout: 180_000 })
    for (const name of ['substrate', 'vacuum', 'ground']) await expect(box(name)).toBeChecked()
    await expect(box('substrate / vacuum interface')).not.toBeChecked()
    await expect(page.getByRole('button', { name: 'Generate again' })).toBeEnabled()
    await expect.poll(painted, { timeout: 30_000 }).toBeGreaterThan(2000)
    // The project folder defaults to <script folder>/simulations; the mesh folder is <project name>_mesh.
    const simulations = ctx.script.replace(/e2e_design\.py$/, '') + 'simulations'
    expect(fs.readdirSync(simulations).some((f) => f.endsWith('_mesh'))).toBe(true)
  })

  test('the groups can be shown and hidden: metal only, everything but the substrate and the vacuum', async () => {
    await page.getByRole('button', { name: 'Metal only' }).click()
    await expect(box('substrate')).not.toBeChecked()
    await expect(box('vacuum')).not.toBeChecked()
    await expect(box('ground')).toBeChecked()
    await expect.poll(painted).toBeGreaterThan(500)
    await page.getByRole('button', { name: 'All except substrate and vacuum' }).click()
    await expect(box('substrate')).not.toBeChecked()
    await expect(box('ground')).toBeChecked()
    await page.getByRole('button', { name: 'Everything' }).click()
    await expect(box('substrate')).toBeChecked()
    await page.getByRole('button', { name: 'Only ground' }).click()
    await expect(box('vacuum')).not.toBeChecked()
    await expect(box('ground')).toBeChecked()
  })

  test('a section cuts the volumes open and shows their mesh', async () => {
    await page.getByRole('button', { name: 'Everything' }).click()
    const radios = page.getByRole('radiogroup', { name: 'Section plane' })
    await radios.getByText('Y', { exact: true }).click()
    await expect(page.getByLabel('Section position')).toBeVisible()
    await expect(page.getByTestId('section-note')).toContainText('cut open')
    const before = await painted()
    await page.getByLabel('Section position').press('End')
    await expect.poll(painted).toBeGreaterThan(500)
    expect(before).toBeGreaterThan(0)
    await page.getByLabel('Keep the other side').check()
    await radios.getByText('Off', { exact: true }).click()
    await expect(page.getByLabel('Section position')).toHaveCount(0)
  })

  test('the next visit finds the mesh again', async () => {
    await page.goto('/mesh') // /mesh redirects to the Mesh subtab
    await expect(page.getByTestId('mesh-stats')).toContainText('tetrahedra', { timeout: 60_000 })
    await expect(page.getByRole('button', { name: 'Generate again' })).toBeEnabled()
  })
})
