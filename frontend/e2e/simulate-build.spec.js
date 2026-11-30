// Simulate page: EXPORT GDS and the BUILD / SOLVE panel ("Build & results" tab),
// without AEDT.
//
// HOW IT WORKS
//  * "Export GDS" (Model & GDS problems block it) first asks where to save the
//    GDS (a native "save as" dialog, POST /api/sim/pick-aedt-save {kind: 'gds'},
//    starting at what the settings give: the "GDS file", else <project folder or
//    the script's folder>/<project name>.gds). An existing file is compared with
//    what would be written (/api/sim/save-check): the same content asks nothing,
//    changed content asks to replace it. Then it POSTs the settings with the
//    chosen file to /api/sim/export-gds. The backend writes the GDS of the design
//    as currently shown (region and boolean edits applied) with the "Top cell name", the
//    ground plane as polygons when "Write ground plane as metal" is on, and the
//    junction shapes on their own layer. No AEDT is involved, so the real backend
//    is used here. The Build & results tab opens and shows "GDS written: <file>,
//    N layer(s), M junction(s)", or the backend's message if it was refused.
//  * "Build <sim>" / "Build & run" (or "Build & send to HPC") ask no dialog: the
//    project goes where the settings say (POST /api/sim/aedt-path: the project
//    folder and name), and the normalized
//    settings are POSTed to /api/sim/jobs ({settings, run}) and open the Build & results
//    tab: a status ("Running", "Finished", "Failed", "Canceled", "No longer
//    tracked"), the elapsed time, a Cancel button while running, links to the
//    project / GDS, the log (fetched incrementally by polling every second) and
//    the per-design results (capacitance matrix, modes, ...). While a job runs
//    the build buttons are disabled. Problems on the Model tab or the chosen
//    simulation disable them too, and the tab lists them ("Fix these before
//    building: ...").
//  * The backend keeps the last job in memory, so a reload picks it up again
//    (GET /api/sim/jobs/current); if the backend restarted, the job is 404 and is
//    shown as "No longer tracked".
//  * "Build & send to HPC" builds here and, when the build succeeds, opens the HPC
//    page with the project and the design's setup preselected.
//  * "Delete AEDT" first asks the backend which .aedt files exist (dry run), then
//    asks you to confirm before deleting them.
//  Real AEDT builds are out of reach for e2e, so /api/sim/jobs* and
//  /api/sim/delete-project are MOCKED here with page.route; nothing can start AEDT.
//  The test backend opens no native dialog, so the "save as" dialog is answered
//  by page.route too, as a user who keeps the suggested folder and name.
//
// Serial, one shared page, reset (and mocks removed) before every test.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from '@playwright/test'
import { SUBSTRATE_UM, answerDialog, openSharedPage, openSimTab, resetSetup, storeThickness, viewer } from './setup-helpers.js'

test.describe.serial('export GDS and the build panel', () => {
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
  let picks // the "save as" dialogs asked for in this test: [{kind, settings}]
  test.beforeEach(async () => {
    await resetSetup(page)
    await storeThickness(page, ctx.script) // the substrate and metal thicknesses are the user's: typed before building
    fs.rmSync(path.join(path.dirname(ctx.script), 'e2e_design.gds'), { force: true }) // no GDS from an earlier test
    picks = await acceptSaveDialogs()
  })

  // Answer the native "save as" dialog of Export GDS / Build like a user who keeps what it suggests: the GDS file
  // setting, else <project folder, or the script's folder>/<project name>.gds (.aedt for a build).
  async function acceptSaveDialogs() {
    const asked = []
    await page.route('**/api/sim/pick-aedt-save', async (route) => {
      const { settings, kind } = route.request().postDataJSON()
      asked.push({ kind, settings })
      const m = settings.model
      const name = (m.project_name || '').trim() || 'simulation'
      const dir = (m.project_dir || '').trim() || path.dirname(ctx.script)
      const file = kind === 'gds' ? (m.gds_file || '').trim() || path.join(dir, `${name}.gds`) : path.join(dir, `${name}.aedt`)
      await route.fulfill({ json: { path: file, directory: path.dirname(file), name: path.parse(file).name } })
    })
    return asked
  }

  const build = () => page.getByRole('button', { name: /^Build (Maxwell 3D|Q3D|Q2D|HFSS Eigenmode|HFSS Driven Modal|HFSS Driven Terminal)$/ })
  const buildRun = () => page.getByRole('button', { name: 'Build & run' })
  const exportGds = () => page.getByRole('button', { name: 'Export GDS' })
  const buildPanel = () => page.getByRole('tabpanel', { name: 'Build & results' })
  const buildTab = () => page.getByRole('tab', { name: 'Build & results', exact: true })

  // ---- a scripted fake of the backend's job endpoints ------------------------
  // `job` is what the backend would answer; tests mutate it between polls.
  async function mockJobs({ startStatus = 409, startDetail = null, current = null } = {}) {
    const state = {
      posts: [], cancels: 0, current,
      job: {
        id: 'j1', action: 'build', status: 'running', started_at: 1, finished_at: null, elapsed_s: 0.5,
        paths: { aedt: 'C:\\e2e\\e2e_design.aedt', gds: 'C:\\e2e\\e2e_design.gds' },
        log: ['Starting AEDT ...'], result: null,
      },
      missing: false,
    }
    const view = (since) => ({ ...state.job, log: state.job.log.slice(since), log_total: state.job.log.length })
    await page.route('**/api/sim/jobs**', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const since = Number(url.searchParams.get('since') || 0)
      if (req.method() === 'POST' && url.pathname.endsWith('/api/sim/jobs')) {
        const body = req.postDataJSON()
        state.posts.push(body)
        if (startDetail) return route.fulfill({ status: startStatus, json: { detail: startDetail } })
        state.job = { ...state.job, action: body.run ? 'build_run' : 'build' }
        state.current = state.job
        return route.fulfill({ json: view(0) })
      }
      if (req.method() === 'POST' && url.pathname.endsWith('/cancel')) {
        state.cancels += 1
        state.job = { ...state.job, status: 'cancelled', finished_at: 5, log: [...state.job.log, 'Canceled by user.'] }
        return route.fulfill({ json: view(0) })
      }
      if (url.pathname.endsWith('/api/sim/jobs/current')) {
        return route.fulfill({ json: state.current ? view(since) : null })
      }
      if (state.missing) return route.fulfill({ status: 404, json: { detail: 'Unknown job.' } })
      return route.fulfill({ json: view(since) })
    })
    return state
  }

  const Q3D_RESULT = {
    ok: true, project: 'C:\\e2e\\e2e_design.aedt', warnings: ['Layer 12 has no metal in the GDS - skipped.'],
    designs: {
      q3d: {
        ok: true, design_name: 'Q3D', ports: [], nets: { ground: ['GND'], signals: [{ net: 'Q1' }] },
        capacitance: { unit: 'fF', nets: ['Q1', 'GND'], matrix: [[80.5, -78.1], [-78.1, 90.2]], file: 'C:\\e2e\\cap.txt' },
      },
    },
  }

  async function stripProblems() {
    // No problems on the tabs: Build enabled.
    await expect(build()).toBeEnabled()
  }

  // ------------------------------- Export GDS (real backend) -------------------------------

  test('Export GDS writes the GDS file next to the script and reports layers and junctions on the Build & results tab', async () => {
    await exportGds().click()
    await expect(buildTab()).toHaveAttribute('aria-selected', 'true')
    const note = buildPanel().locator('.sim-notice-ok')
    await expect(note).toContainText('GDS written: e2e_design.gds')
    expect(picks.map((x) => x.kind)).toEqual(['gds']) // asked where to save it first
    await expect(note).toContainText('1 layer(s), 0 junction(s)')
    const file = path.join(path.dirname(ctx.script), 'e2e_design.gds')
    expect(fs.existsSync(file)).toBe(true)
    // A GDSII stream starts with a HEADER record: length 6, type 0x00, datatype 0x02.
    expect([...fs.readFileSync(file).subarray(0, 4)]).toEqual([0x00, 0x06, 0x00, 0x02])
  })

  test('Export GDS over an existing file: the same content asks nothing; changed content asks to replace it, and No keeps the old file', async () => {
    const file = path.join(path.dirname(ctx.script), 'e2e_design.gds')
    await exportGds().click()
    await expect(buildPanel().locator('.sim-notice-ok')).toContainText('0 junction(s)')
    const first = fs.readFileSync(file)
    // the same design again: nothing to replace, so no question
    let asked = ''
    const onDialog = (d) => { asked = d.message(); d.dismiss() }
    page.on('dialog', onDialog)
    await openSimTab(page, 'Model & GDS')
    await exportGds().click()
    await expect.poll(() => picks.length).toBe(2)
    await expect(buildPanel().locator('.sim-notice-ok')).toContainText('GDS written: e2e_design.gds')
    expect(asked).toBe('')
    page.off('dialog', onDialog)
    // (that export rewrote the file - the same geometry, but a GDS header holds the time it was written)
    const kept = fs.readFileSync(file)
    // a junction makes the file differ: asked first; No keeps the old file
    await page.request.post('/api/design/junctions', {
      data: {
        wires: [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0.06], [0, 0.3]] }],
        points: [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.2], length_um: 2 }],
      },
    })
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    let dlg = answerDialog(page, false)
    await exportGds().click()
    await expect.poll(() => dlg.message).toBe('e2e_design.gds already exists and would change. Replace it?')
    expect(fs.readFileSync(file).equals(kept)).toBe(true)
    dlg = answerDialog(page, true)
    await exportGds().click()
    await expect(buildPanel().locator('.sim-notice-ok')).toContainText('1 junction(s)')
    expect(fs.readFileSync(file).length).toBeGreaterThan(first.length) // replaced: the junction's polygons were added
  })

  test('Export GDS counts the drawn junctions', async () => {
    await page.request.post('/api/design/junctions', {
      data: {
        wires: [{ id: 'w1', name: 'wire1', layer: 1, width_um: 3, points: [[0, 0.06], [0, 0.3]] }],
        points: [{ id: 'p1', name: 'JJ1', wire: 'w1', pos: [0, 0.2], length_um: 2 }],
      },
    })
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await exportGds().click()
    await expect(buildPanel().locator('.sim-notice-ok')).toContainText('1 junction(s)')
  })

  test('Export GDS also works while fine-mesh rules exist', async () => {
    const q1 = [2, 3] // Q1's pads
    const prop = await (await page.request.post('/api/design/mesh-rules/propose', { data: { shape_ids: q1 } })).json()
    await page.request.post('/api/design/mesh-rules', { data: { rules: prop.map((r, i) => ({ ...r, id: 'm' + (i + 1), name: 'mesh' + (i + 1) })) } })
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await exportGds().click()
    await expect(buildPanel().locator('.sim-notice-ok')).toContainText('GDS written: e2e_design.gds')
  })

  test('the GDS goes where the GDS file setting says', async () => {
    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sim-e2e-gds-')), 'custom.gds')
    const model = await openSimTab(page, 'Model & GDS')
    await model.getByLabel('GDS file').fill(dest)
    await exportGds().click()
    await expect(buildPanel().locator('.sim-notice-ok')).toContainText('GDS written: custom.gds')
    expect(picks[0].settings.model.gds_file).toBe(dest) // the save dialog starts at it
    expect(fs.existsSync(dest)).toBe(true)
  })

  test('the exported GDS follows the simulation region', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-e2e-gds-'))
    const exportTo = async (name) => {
      const model = await openSimTab(page, 'Model & GDS')
      await model.getByLabel('GDS file').fill(path.join(dir, name))
      await exportGds().click()
      await expect(buildPanel().locator('.sim-notice-ok')).toContainText(`GDS written: ${name}`)
      return fs.statSync(path.join(dir, name)).size
    }
    const fullSize = await exportTo('full.gds')
    // Simulate only Q1 (no extra ground): no feed line and no ground plane are written.
    await page.request.post('/api/design/region', { data: { region: { method: 'objects', components: ['Q1'] } } })
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    const partSize = await exportTo('part.gds')
    expect(partSize).toBeLessThan(fullSize)
  })

  test('a project name the backend refuses shows its message on the Build & results tab', async () => {
    const model = await openSimTab(page, 'Model & GDS')
    await model.getByLabel('Project name').fill('a:b')
    await exportGds().click()
    await expect(buildTab()).toHaveAttribute('aria-selected', 'true')
    await expect(buildPanel().locator('.sim-notice-error')).toBeVisible()
    await expect(buildPanel().locator('.sim-notice-ok')).toHaveCount(0)
  })

  test('with no job and no GDS the tab explains Build versus Build & run', async () => {
    await buildTab().click()
    await expect(buildPanel()).toContainText('Build writes the GDS and creates the chosen simulation')
    await expect(buildPanel()).toContainText('Build & run also solves it')
  })

  // ------------------------------- Build jobs (mocked) -------------------------------

  test('Build posts the normalized settings ({run:false}), shows the running job with its log, then the finished results', async () => {
    const api = await mockJobs()
    await stripProblems()
    await build().click()
    await expect(buildTab()).toHaveAttribute('aria-selected', 'true')
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Running')
    await expect(buildPanel()).toContainText('Build · ') // the action label: Build (not Build & run)
    await expect(buildPanel().getByRole('button', { name: 'Cancel' })).toBeVisible()
    await expect(buildPanel().locator('.sim-log pre')).toContainText('Starting AEDT ...')
    // The settings that were sent: normalized, exactly one simulation enabled, numbers as numbers.
    expect(api.posts).toHaveLength(1)
    expect(api.posts[0].run).toBe(false)
    expect(picks).toEqual([]) // a build asks no save dialog
    const s = api.posts[0].settings
    expect(s.model).toMatchObject({ project_name: 'e2e_design', project_dir: path.join(path.dirname(ctx.script), 'simulations') }) // the script's name, in the simulations folder beside it
    expect(s.model.build_sim).toBe('q3d')
    expect(s.q3d).toMatchObject({ enabled: true, max_passes: 10, design_name: 'Q3D' })
    expect(s.eigenmode.enabled).toBe(false)
    expect(s.model.substrate_thickness).toBe(SUBSTRATE_UM) // as typed
    // While it runs, Build / Build & run / Delete AEDT are disabled and the tab shows a spinner.
    await expect(build()).toBeDisabled()
    await expect(buildRun()).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Delete AEDT' })).toBeDisabled()
    await expect(buildTab().locator('.sim-tab-status.running')).toBeVisible()

    // The backend logs more, then finishes.
    api.job = { ...api.job, log: [...api.job.log, 'Importing GDS layer 1', 'Project saved'] }
    await expect(buildPanel().locator('.sim-log pre')).toContainText('Project saved', { timeout: 10_000 })
    api.job = { ...api.job, status: 'succeeded', finished_at: 6, elapsed_s: 5.5, result: Q3D_RESULT }
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Finished', { timeout: 10_000 })
    await expect(buildPanel().getByRole('button', { name: 'Cancel' })).toHaveCount(0)
    await expect(buildPanel().locator('.sim-result')).toContainText('Q3D')
    await expect(buildPanel().locator('.sim-matrix')).toContainText('80.5')
    await expect(buildPanel().locator('.sim-warnings')).toContainText('Layer 12 has no metal in the GDS - skipped.')
    await expect(buildPanel().getByRole('link', { name: 'Run on HPC' })).toBeVisible()
    await expect(buildTab().locator('.sim-tab-status.succeeded')).toBeVisible()
    await expect(build()).toBeEnabled() // ready for the next build
  })

  test('Build & run posts {run:true} and labels the job "Build & run"', async () => {
    const api = await mockJobs()
    await buildRun().click()
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Running')
    await expect(buildPanel()).toContainText('Build & run · ')
    expect(api.posts[0].run).toBe(true)
  })

  test('Cancel stops the job: the backend is asked, the status becomes Canceled, the build buttons come back', async () => {
    const api = await mockJobs()
    await build().click()
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Running')
    await buildPanel().getByRole('button', { name: 'Cancel' }).click()
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Canceled')
    expect(api.cancels).toBe(1)
    await expect(buildPanel().locator('.sim-log pre')).toContainText('Canceled by user.')
    await expect(buildPanel().getByRole('button', { name: 'Cancel' })).toHaveCount(0)
    await expect(build()).toBeEnabled()
  })

  test('a failed job shows Failed, the error and the log (open)', async () => {
    const api = await mockJobs()
    await build().click()
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Running')
    api.job = {
      ...api.job, status: 'failed', finished_at: 3, log: [...api.job.log, 'Traceback ...'],
      result: { ok: false, error: 'GDS import of layer 1 produced no objects.', designs: {}, warnings: [] },
    }
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Failed', { timeout: 10_000 })
    await expect(buildPanel().locator('.sim-result.failed')).toContainText('GDS import of layer 1 produced no objects.')
    await expect(buildPanel().locator('details.sim-log')).toHaveAttribute('open', '')
    await expect(buildTab().locator('.sim-tab-status.failed')).toBeVisible()
  })

  test('a design that failed inside a finished build shows its error under its name', async () => {
    const api = await mockJobs()
    await build().click()
    api.job = {
      ...api.job, status: 'succeeded', finished_at: 3,
      result: { ok: true, designs: { q3d: { ok: false, design_name: 'Q3D', error: 'Analysis of Q3D / Setup1 failed' } }, warnings: [] },
    }
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Finished', { timeout: 10_000 })
    await expect(buildPanel().locator('.sim-result.failed')).toContainText('Analysis of Q3D / Setup1 failed')
  })

  test('a refused start (backend busy) shows the message without its status code and no job', async () => {
    const api = await mockJobs({ startDetail: 'A build is already running.' })
    await build().click()
    await expect(buildTab()).toHaveAttribute('aria-selected', 'true')
    await expect(buildPanel().locator('.sim-notice-error')).toHaveText('A build is already running.')
    await expect(buildPanel().locator('.sim-job-status')).toHaveCount(0)
    expect(api.posts).toHaveLength(1)
    await expect(build()).toBeEnabled()
  })

  test('problems block the build: buttons disabled with the blockers as tooltip, listed on the Build & results tab, nothing is sent', async () => {
    const api = await mockJobs()
    const q3d = await openSimTab(page, 'Q3D')
    await q3d.getByLabel('Design name').fill('')
    await expect(build()).toBeDisabled()
    await expect(build()).toHaveAttribute('title', 'Q3D has 1 problem')
    await expect(buildRun()).toBeDisabled()
    await buildTab().click()
    await expect(buildPanel().locator('.sim-build-blockers')).toContainText('Fix these before building: Q3D has 1 problem.')
    await expect(build()).toBeDisabled()
    expect(api.posts).toHaveLength(0)
  })

  test('a running job is picked up again after a reload (GET /jobs/current) and keeps blocking new builds', async () => {
    const api = await mockJobs()
    api.current = api.job // the backend has a running job
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    await expect(buildTab().locator('.sim-tab-status.running')).toBeVisible()
    await expect(build()).toBeDisabled()
    await buildTab().click()
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Running')
    await expect(buildPanel().locator('.sim-log pre')).toContainText('Starting AEDT ...')
  })

  test('if the backend forgot the job (restart) it shows as "No longer tracked" with an explanation', async () => {
    const api = await mockJobs()
    api.current = api.job
    await page.reload()
    await expect(viewer(page)).toBeVisible()
    api.missing = true // the next poll gets a 404
    await buildTab().click()
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('No longer tracked', { timeout: 10_000 })
    await expect(buildPanel()).toContainText('The backend restarted, so this job is no longer tracked.')
    await expect(build()).toBeEnabled()
  })

  test('Build & send to HPC: a successful build opens the HPC page with the project and the setup preselected', async () => {
    const api = await mockJobs()
    await page.getByRole('group', { name: 'Run on' }).getByRole('button', { name: 'HPC' }).click()
    await page.getByRole('button', { name: 'Build & send to HPC' }).click()
    await expect(buildPanel()).toContainText('Runs on the HPC')
    expect(api.posts[0].run).toBe(false) // built here, solved on the cluster
    await expect(page).toHaveURL(/\/simulate$/) // still building
    api.job = { ...api.job, status: 'succeeded', finished_at: 4, result: Q3D_RESULT }
    await expect(page).toHaveURL(/\/hpc\?/, { timeout: 15_000 })
    const url = new URL(page.url())
    expect(url.searchParams.get('aedt')).toBe('C:\\e2e\\e2e_design.aedt')
    expect(url.searchParams.get('target')).toBe('Q3D:Nominal:Setup1')
  })

  test('Build & send to HPC: a failed build stays on the Simulate page', async () => {
    const api = await mockJobs()
    await page.getByRole('group', { name: 'Run on' }).getByRole('button', { name: 'HPC' }).click()
    await page.getByRole('button', { name: 'Build & send to HPC' }).click()
    api.job = { ...api.job, status: 'failed', finished_at: 4, result: { ok: false, error: 'boom', designs: {}, warnings: [] } }
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Failed', { timeout: 10_000 })
    await expect(page).toHaveURL(/\/simulate$/)
  })

  // ------------------------------- Delete AEDT (mocked) -------------------------------

  test('Delete AEDT: nothing to delete says so without asking; files found need a confirmation and only then are deleted', async () => {
    const calls = []
    let existing = []
    await page.route('**/api/sim/delete-project', async (route) => {
      const body = route.request().postDataJSON()
      calls.push(body.dry_run)
      await route.fulfill({ json: { paths: existing, deleted: !body.dry_run } })
    })
    await page.getByRole('button', { name: 'Delete AEDT' }).click()
    await expect(page.getByText('No AEDT project files to delete.')).toBeVisible()
    expect(calls).toEqual([true]) // only the dry run

    existing = ['C:\\e2e\\e2e_design.aedt', 'C:\\e2e\\e2e_design.aedtresults']
    let dlg = answerDialog(page, false)
    await page.getByRole('button', { name: 'Delete AEDT' }).click()
    await expect.poll(() => dlg.message).toContain('Permanently delete these AEDT files?')
    expect(dlg.message).toContain('e2e_design.aedtresults')
    expect(calls).toEqual([true, true]) // declined: still no real delete

    dlg = answerDialog(page, true)
    await page.getByRole('button', { name: 'Delete AEDT' }).click()
    await expect(page.getByText('Deleted e2e_design.aedt, e2e_design.aedtresults.')).toBeVisible()
    expect(calls).toEqual([true, true, true, false])
  })

  test('Delete AEDT: a backend refusal (project in use) is shown as an error notice', async () => {
    await page.route('**/api/sim/delete-project', (route) =>
      route.fulfill({ status: 409, json: { detail: 'The project is open in AEDT.' } }))
    await page.getByRole('button', { name: 'Delete AEDT' }).click()
    await expect(page.locator('.sim-notice-error')).toContainText('The project is open in AEDT.')
  })

  test('the project / GDS links of a job ask the backend to reveal the file', async () => {
    const revealed = []
    await page.route('**/api/sim/reveal', async (route) => {
      revealed.push(route.request().postDataJSON().path)
      await route.fulfill({ status: 204, body: '' })
    })
    const api = await mockJobs()
    await build().click()
    await expect(buildPanel().locator('.sim-job-status')).toHaveText('Running')
    await buildPanel().getByRole('button', { name: 'e2e_design.gds' }).click()
    await expect.poll(() => revealed).toEqual([api.job.paths.gds])
  })
})
