// HPC page (/hpc), part 3: submitting an AEDT project to Slurm, the job
// settings checks (src/hpc/checkSlurm.js), the script preview, the Solve
// target and the Jobs table. All /api/hpc/* traffic is faked (see
// hpc-login.spec.js); the native file dialog and the "last build" lookup are
// answered by the test.
//
// Submit form rules
//   - Local .aedt project: a path (surrounding quotes are stripped), Browse
//     (native dialog on the backend computer, starts in the current folder)
//     and "Last build" (project of the last Simulate build, else the message
//     "No build yet - build a project on the Simulate page first, or type its path.").
//     Opening /hpc?aedt=<path>&target=<Design:Nominal:Setup> (link from the
//     Simulate page) prefills both and shows a "ready to submit" notice.
//   - Resources (each only written into the script when set): Nodes, Tasks
//     (total), Tasks per node, CPUs per task (default 8), Memory per node
//     (default 32G), Memory per CPU, GPUs (total), GPUs per node; a #SBATCH tooltip on each. Memory per node
//     and per CPU exclude each other (the other box is disabled while one is
//     filled). Also Time limit (default 04:00:00), setup commands (module
//     load ansys), extra #SBATCH lines, an optional solve command, and the
//     "download automatically" checkbox.
//   - checkSlurm validates the settings live: a list ("Job settings to fix",
//     role=alert) explains what is wrong and Preview + Submit stay disabled
//     until it is empty. It also compares against the biggest node of the
//     chosen partition from the site resource tables.
//   - Preview job script POSTs /hpc/script {aedt_name, slurm} and shows the
//     Slurm script (works without login/project: name project.aedt).
//   - Submit to Slurm needs a login, a project path, an existing remote
//     folder and no problems; it POSTs /hpc/jobs {aedt_path, remote_base,
//     slurm, auto_fetch} and reloads the job list.
//   - Solve: once the path ends in .aedt the project's setups are read
//     (GET /hpc/aedt-setups, debounced) and Solve becomes a dropdown
//     ("Every setup in the project" + targets); on error/without project it is
//     free text. A remembered target the project lacks stays as "(not in this project)".
//
// Jobs table rules
//   - Columns Job (name, message, tooltip with paths), Slurm id, State
//     (color: COMPLETED ok, RUNNING run, PENDING/UPLOADING wait, other final
//     states bad; UPLOADING shows the percentage), Elapsed, Submitted,
//     Results (download state) and the actions: Slurm log, "Solve a different
//     frequency sweep" (or "Run this sweep again" on a re-run), download
//     results, save, cancel (asks to confirm first), forget (remove from list,
//     only for finished jobs).
//   - While any job is not final (or downloading) the list is polled every 5 s.
//   - "No HPC jobs yet." when empty; Refresh asks Slurm and needs a login.
import { expect, test } from '@playwright/test'
import { HPC_SITE_WITH_RESOURCES, hpcJob, mockHpc } from './pages-helpers.js'

const aedt = (page) => page.getByPlaceholder('D:\\...\\chip.aedt')
const previewBtn = (page) => page.getByRole('button', { name: 'Preview job script' })
const submitBtn = (page) => page.getByRole('button', { name: 'Submit to Slurm' })
const problems = (page) => page.getByRole('alert', { name: 'Job settings to fix' })
const banner = (page) => page.locator('.banner-error')
const jobRow = (page, name) => page.locator('table.hpc-jobs tbody tr', { has: page.getByRole('cell', { name, exact: false }).first() })
const timeLimit = (page) => page.locator('.hpc-field', { hasText: 'Time limit' }).getByRole('textbox')

async function openHpc(page, opts, url = '/hpc') {
  const ctl = await mockHpc(page, opts)
  await page.goto(url)
  await expect(page.getByLabel('Host', { exact: true })).toHaveValue('login.cluster.edu')
  return ctl
}
async function login(page, ctl) {
  ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
  await expect(page.getByRole('status')).toContainText('Connected to')
  await expect(page.getByRole('combobox', { name: 'Account' })).toBeVisible() // user-info arrived
}

test.describe('the project path', () => {
  test('Browse fills the path from the native dialog, starting in the current folder', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.pickedAedt = 'D:\\chips\\chipA.aedt'
    await aedt(page).fill('D:\\old\\folder\\x.aedt')
    await page.locator('.hpc-field', { hasText: 'Local .aedt project' }).getByRole('button', { name: 'Browse' }).click()
    await expect(aedt(page)).toHaveValue('D:\\chips\\chipA.aedt')
    expect(ctl.calls('/pick-aedt')[0].body).toEqual({ initial_dir: 'D:\\old\\folder' })
  })

  test('canceling the dialog keeps the typed path', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.pickedAedt = null
    await aedt(page).fill('D:\\keep\\me.aedt')
    await page.locator('.hpc-field', { hasText: 'Local .aedt project' }).getByRole('button', { name: 'Browse' }).click()
    await expect.poll(() => ctl.calls('/pick-aedt').length).toBe(1)
    await expect(aedt(page)).toHaveValue('D:\\keep\\me.aedt')
  })

  test('Last build takes the project of the last Simulate build', async ({ page }) => {
    await openHpc(page)
    await page.route('**/api/sim/jobs/current**', (route) => route.fulfill({ json: { paths: { aedt: 'D:\\builds\\chip.aedt' } } }))
    await page.getByRole('button', { name: 'Last build' }).click()
    await expect(aedt(page)).toHaveValue('D:\\builds\\chip.aedt')
  })

  test('Last build with no build yet says so', async ({ page }) => {
    await openHpc(page)
    await page.route('**/api/sim/jobs/current**', (route) => route.fulfill({ json: null }))
    await page.getByRole('button', { name: 'Last build' }).click()
    await expect(banner(page)).toContainText('No build yet - build a project on the Simulate page first, or type its path.')
  })

  test('coming from the Simulate page (?aedt=&target=) prefills the project and solve target with a notice', async ({ page }) => {
    const ctl = await openHpc(page, undefined, '/hpc?aedt=D%3A%5Cb%5Cchip.aedt&target=Q1%3ANominal%3ASetup1')
    await expect(aedt(page)).toHaveValue('D:\\b\\chip.aedt')
    const notice = page.locator('.sim-notice-ok')
    await expect(notice).toContainText('Built on the Simulate page and ready to submit (solving Q1:Nominal:Setup1). Connect above first.')
    await login(page, ctl)
    await expect(notice).not.toContainText('Connect above first')
  })
})

test.describe('resources and the settings checks', () => {
  test('defaults: 8 CPUs, 32G per node, 04:00:00, eight resource boxes with their #SBATCH flag as tooltip', async ({ page }) => {
    await openHpc(page)
    const flags = {
      Nodes: 'nodes', 'Tasks (total)': 'ntasks', 'Tasks per node': 'ntasks-per-node',
      'CPUs per task': 'cpus-per-task', 'Memory per node': 'mem', 'Memory per CPU': 'mem-per-cpu',
      'GPUs (total)': 'gpus', 'GPUs per node': 'gpus-per-node',
    }
    for (const [label, flag] of Object.entries(flags)) {
      await expect(page.getByLabel(label, { exact: true })).toHaveAttribute('title', `#SBATCH --${flag}`)
    }
    await expect(page.getByLabel('CPUs per task')).toHaveValue('8')
    await expect(page.getByLabel('Memory per node')).toHaveValue('32G')
    await expect(page.getByLabel('Nodes', { exact: true })).toHaveValue('')
    await expect(timeLimit(page)).toHaveValue('04:00:00')
    await expect(problems(page)).toHaveCount(0)
    await expect(previewBtn(page)).toBeEnabled()
  })

  test('memory per node and memory per CPU exclude each other', async ({ page }) => {
    await openHpc(page)
    const perNode = page.getByLabel('Memory per node')
    const perCpu = page.getByLabel('Memory per CPU')
    await expect(perCpu).toBeDisabled()
    await perNode.fill('')
    await expect(perCpu).toBeEnabled()
    await perCpu.fill('4G')
    await expect(perNode).toBeDisabled()
  })

  test('problems are listed and Preview and Submit are disabled until they are fixed', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await aedt(page).fill('D:\\c.aedt')
    await expect(submitBtn(page)).toBeEnabled()
    await page.getByLabel('CPUs per task').fill('many')
    await timeLimit(page).fill('4 hours')
    await expect(problems(page).getByRole('listitem')).toHaveText([
      'CPUs per task must be a whole number above 0.',
      'Time limit must look like 04:00:00 or 1-00:00:00.',
    ])
    await expect(previewBtn(page)).toBeDisabled()
    await expect(previewBtn(page)).toHaveAttribute('title', 'Fix the job settings first')
    await expect(submitBtn(page)).toBeDisabled()
    await expect(submitBtn(page)).toHaveAttribute('title', 'Fix the job settings first')
    await page.getByLabel('CPUs per task').fill('4')
    await timeLimit(page).fill('1-00:00:00')
    await expect(problems(page)).toHaveCount(0)
    await expect(submitBtn(page)).toBeEnabled()
  })

  const cases = [
    ['no core count', async (p) => { await p.getByLabel('CPUs per task').fill('') },
      'Say how many cores the job needs: CPUs per task (and/or tasks, tasks per node).'],
    ['no memory at all', async (p) => { await p.getByLabel('Memory per node').fill('') },
      'Say how much memory the job needs: memory per node or memory per CPU.'],
    ['bad memory syntax', async (p) => { await p.getByLabel('Memory per node').fill('lots') },
      'Memory per node must look like 32G (a whole number, optional K/M/G/T).'],
    ['tasks that do not fit on the nodes', async (p) => {
      await p.getByLabel('Nodes', { exact: true }).fill('1'); await p.getByLabel('Tasks (total)').fill('10')
      await p.getByLabel('Tasks per node').fill('4')
    }, '10 tasks do not fit on 1 node(s) × 4 per node.'],
    ['fewer tasks than nodes', async (p) => {
      await p.getByLabel('Nodes', { exact: true }).fill('4'); await p.getByLabel('Tasks (total)').fill('2')
    }, '2 task(s) cannot spread over 4 nodes.'],
    ['zero nodes', async (p) => { await p.getByLabel('Nodes', { exact: true }).fill('0') },
      'Nodes must be a whole number above 0.'],
  ]
  for (const [name, act, msg] of cases) {
    test(`checks: ${name}`, async ({ page }) => {
      await openHpc(page)
      await act(page)
      await expect(problems(page)).toContainText(msg)
      await expect(previewBtn(page)).toBeDisabled()
    })
  }

  test('checks against the biggest node of the chosen partition from the site tables', async ({ page }) => {
    await openHpc(page, { site: HPC_SITE_WITH_RESOURCES })
    await page.getByLabel('CPUs per task').fill('32')
    await expect(problems(page)).toContainText('32 CPUs per node is more than the biggest main node has (16).')
    await page.getByRole('combobox', { name: 'Partition' }).selectOption('bigmem')
    await expect(problems(page)).toHaveCount(0)
    await page.getByLabel('Memory per node').fill('2000G')
    await expect(problems(page)).toContainText('2000 GB per node is more than the biggest bigmem node has (1024 GB).')
  })

  test('the job settings are remembered across a reload', async ({ page }) => {
    await openHpc(page)
    await page.getByLabel('CPUs per task').fill('12')
    await page.getByLabel('Memory per node').fill('')
    await page.getByLabel('Memory per CPU').fill('3G')
    await timeLimit(page).fill('02:30:00')
    await page.getByLabel('Extra #SBATCH lines').fill('--exclusive')
    await page.getByRole('checkbox', { name: /Download the results automatically/ }).uncheck()
    await page.reload()
    await expect(page.getByLabel('CPUs per task')).toHaveValue('12')
    await expect(page.getByLabel('Memory per CPU')).toHaveValue('3G')
    await expect(timeLimit(page)).toHaveValue('02:30:00')
    await expect(page.getByLabel('Extra #SBATCH lines')).toHaveValue('--exclusive')
    await expect(page.getByRole('checkbox', { name: /Download the results automatically/ })).not.toBeChecked()
  })
})

test.describe('script preview', () => {
  test('sends the project file name and the Slurm settings and shows the returned script, even before login', async ({ page }) => {
    const ctl = await openHpc(page)
    await aedt(page).fill('D:\\chips\\chipA.aedt')
    await previewBtn(page).click()
    await expect(page.locator('pre.hpc-script')).toContainText('#SBATCH --partition=main')
    const body = ctl.calls('/script')[0].body
    expect(body.aedt_name).toBe('chipA.aedt')
    expect(body.slurm).toMatchObject({ partition: 'main', cpus: 8, mem: '32G', time: '04:00:00' })
  })

  test('without a project the placeholder name project.aedt is used', async ({ page }) => {
    const ctl = await openHpc(page)
    await previewBtn(page).click()
    await expect.poll(() => ctl.calls('/script')[0]?.body.aedt_name).toBe('project.aedt')
  })

  test('a refusal from the backend is shown in the banner', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.scriptError = 'Fix the job settings: cpus too many'
    await previewBtn(page).click()
    await expect(banner(page)).toHaveText('Fix the job settings: cpus too many')
  })
})

test.describe('solve target', () => {
  const SETUPS = {
    designs: ['Q1', 'Q2'],
    targets: [
      { value: 'Q1', label: 'Q1 - every setup' },
      { value: 'Q1:Setup1', label: 'Q1 / Setup1' },
      { value: 'Q1:ParametricSetup1', label: 'Q1 / ParametricSetup1 (optimetrics)' },
      { value: 'Q2:Setup1', label: 'Q2 / Setup1' },
    ],
  }

  test('is free text until a .aedt project is given', async ({ page }) => {
    const ctl = await openHpc(page)
    const solve = page.getByLabel('Solve', { exact: true })
    await expect(solve).toHaveAttribute('placeholder', 'choose the .aedt project first')
    await aedt(page).fill('D:\\chips\\notes.txt')
    await page.waitForTimeout(500)
    expect(ctl.calls('/aedt-setups')).toHaveLength(0)
  })

  test('becomes a dropdown of the setups in the project, and the pick is remembered', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setups = SETUPS
    await aedt(page).fill('"D:\\chips\\chipA.aedt"') // pasted "Copy as path": quotes stripped
    const sel = page.getByRole('combobox', { name: 'Solve' })
    await expect(sel.locator('option')).toHaveText(['Every setup in the project', ...SETUPS.targets.map((t) => t.label)])
    await expect(sel).toHaveValue('')
    expect(ctl.calls('/aedt-setups').at(-1).query.path).toBe('D:\\chips\\chipA.aedt')
    await sel.selectOption('Q2:Setup1')
    await page.reload()
    await aedt(page).fill('D:\\chips\\chipA.aedt')
    await expect(page.getByRole('combobox', { name: 'Solve' })).toHaveValue('Q2:Setup1')
  })

  test('typing only asks the backend after a pause', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setups = SETUPS
    await aedt(page).pressSequentially('D:\\a.aedt', { delay: 20 })
    await aedt(page).pressSequentially('x', { delay: 20 })
    await aedt(page).fill('D:\\ab.aedt')
    await expect(page.getByRole('combobox', { name: 'Solve' })).toBeVisible()
    expect(ctl.calls('/aedt-setups').map((r) => r.query.path)).toEqual(['D:\\ab.aedt'])
  })

  test('an unreadable project leaves a free-text box and shows the reason as its tooltip', async ({ page }) => {
    const ctl = await openHpc(page)
    ctl.setups = { error: 'Could not read D:/p.aedt: broken' }
    await aedt(page).fill('D:\\p.aedt')
    const solve = page.getByLabel('Solve', { exact: true })
    await expect(solve).toHaveAttribute('placeholder', 'Design:Nominal:Setup1')
    await expect(solve).toHaveAttribute('title', 'Could not read D:/p.aedt: broken')
  })

  test('a remembered target the project does not have stays selectable, marked "(not in this project)"', async ({ page }) => {
    const ctl = await openHpc(page, undefined, '/hpc?target=Old%3ASetup9')
    ctl.setups = SETUPS
    await aedt(page).fill('D:\\chips\\chipA.aedt')
    const sel = page.getByRole('combobox', { name: 'Solve' })
    await expect(sel.locator('option').last()).toHaveText('Old:Setup9 (not in this project)')
    await expect(sel).toHaveValue('Old:Setup9')
  })
})

test.describe('submit', () => {
  test('is disabled until logged in with a project and an existing remote folder', async ({ page }) => {
    const ctl = await openHpc(page)
    await expect(submitBtn(page)).toBeDisabled()
    await expect(submitBtn(page)).toHaveAttribute('title', 'Connect first')
    await login(page, ctl)
    await expect(submitBtn(page)).toBeDisabled() // no project yet
    await aedt(page).fill('D:\\c.aedt')
    await expect(submitBtn(page)).toBeEnabled()
    await expect(submitBtn(page)).toHaveAttribute('title', 'Upload the project and sbatch it')
    await page.getByRole('combobox', { name: 'Storage' }).selectOption('proj_x') // exists: false
    await expect(submitBtn(page)).toBeDisabled()
  })

  test('posts project, remote folder, Slurm settings and auto_fetch, then the new job appears', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    await page.getByRole('combobox', { name: 'Storage' }).selectOption('scratch')
    await page.getByLabel('Subfolder').fill('/runs/')
    await page.getByRole('checkbox', { name: /Download the results automatically/ }).uncheck()
    await aedt(page).fill('D:\\chips\\chipA.aedt')
    await page.getByLabel('Nodes', { exact: true }).fill('2')
    await submitBtn(page).click()
    await expect(jobRow(page, 'chipA')).toBeVisible()
    await expect(jobRow(page, 'chipA')).toContainText('PENDING')
    const body = ctl.calls('/jobs').find((r) => r.method === 'POST').body
    expect(body).toMatchObject({
      aedt_path: 'D:\\chips\\chipA.aedt', remote_base: '/scratch/alice/runs', auto_fetch: false,
      slurm: { partition: 'main', account: 'acct_b', nodes: '2', cpus: 8, mem: '32G', time: '04:00:00' },
    })
    await expect(page.getByText('No HPC jobs yet.')).toHaveCount(0)
  })

  test('a failed submit is shown and Submit is usable again', async ({ page }) => {
    const ctl = await openHpc(page)
    await login(page, ctl)
    ctl.submitError = 'upload failed: disk quota exceeded'
    await aedt(page).fill('D:\\chips\\chipA.aedt')
    await submitBtn(page).click()
    await expect(banner(page)).toHaveText('upload failed: disk quota exceeded')
    await expect(submitBtn(page)).toBeEnabled()
  })

  test('the typed remote folder is used when the cluster reports no storage places', async ({ page }) => {
    const ctl = await openHpc(page, { userInfo: { accounts: [], default_account: null, storage: [] } })
    ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
    await expect(page.getByRole('status')).toContainText('Connected to')
    await aedt(page).fill('D:\\c.aedt')
    await submitBtn(page).click()
    await expect.poll(() => ctl.calls('/jobs').find((r) => r.method === 'POST')?.body.remote_base).toBe('~/aedt_runs')
  })
})

test.describe('jobs table', () => {
  test('says there are no jobs yet', async ({ page }) => {
    await openHpc(page)
    await expect(page.getByText('No HPC jobs yet.')).toBeVisible()
  })

  test('shows name, message, Slurm id, state, elapsed, submit time and results per job', async ({ page }) => {
    await openHpc(page, { jobs: [
      hpcJob({ message: 'Solved in 1 h' }),
      hpcJob({ id: 'j2', name: 'chipB', slurm_id: null, state: 'UPLOADING', progress: 0.426, elapsed: null, submitted_at: null }),
    ] })
    const a = jobRow(page, 'chipA').getByRole('cell')
    await expect(a.nth(0)).toContainText('chipASolved in 1 h')
    await expect(a.nth(0)).toHaveAttribute('title', 'D:\\chips\\chipA.aedt\nalice@login.cluster.edu:/scratch/alice/aedt_runs/chipA_1')
    await expect(a.nth(1)).toHaveText('1001')
    await expect(a.nth(3)).toHaveText('01:02:03')
    await expect(a.nth(4)).toHaveText(new Date(1700000000 * 1000).toLocaleString())
    await expect(a.nth(5)).toHaveText('—')
    const b = jobRow(page, 'chipB').getByRole('cell')
    await expect(b.nth(1)).toHaveText('—')
    await expect(b.nth(2)).toHaveText('UPLOADING 43%')
    await expect(b.nth(3)).toHaveText('—')
    await expect(b.nth(4)).toHaveText('—')
  })

  for (const [state, cls] of [['COMPLETED', 'ok'], ['RUNNING', 'run'], ['PENDING', 'wait'], ['UPLOADING', 'wait'],
    ['FAILED', 'bad'], ['TIMEOUT', 'bad'], ['OUT_OF_MEMORY', 'bad'], ['CANCELLED', 'bad']]) {
    test(`the ${state} state is colored "${cls}"`, async ({ page }) => {
      await openHpc(page, { jobs: [hpcJob({ state })] })
      await expect(page.locator('.hpc-state', { hasText: state.replace('CANCELLED', 'CANCELED') }).first()).toHaveClass(new RegExp(`\\b${cls}\\b`))
    })
  }

  test('the results column shows done / failed (message as tooltip) / downloading with bytes', async ({ page }) => {
    await openHpc(page, { jobs: [
      hpcJob({ id: 'a', name: 'done', fetch: { state: 'done' } }),
      hpcJob({ id: 'b', name: 'failed', fetch: { state: 'failed', message: 'disk full' } }),
      hpcJob({ id: 'c', name: 'running', fetch: { state: 'running', done_bytes: 1536 * 1024 } }),
    ] })
    await expect(jobRow(page, 'done').locator('td').nth(5).locator('.hpc-state')).toHaveClass(/ok/)
    const failed = jobRow(page, 'failed').locator('td').nth(5).locator('.hpc-state')
    await expect(failed).toHaveClass(/bad/)
    await expect(failed).toHaveAttribute('title', 'disk full')
    await expect(jobRow(page, 'running').locator('td').nth(5)).toHaveText('downloading 1.5 MB')
  })

  test('before login every action is disabled except forgetting a finished job; Refresh needs a login', async ({ page }) => {
    await openHpc(page, { jobs: [hpcJob()] })
    const row = jobRow(page, 'chipA')
    await expect(row.getByTitle('Show the Slurm log')).toBeDisabled()
    await expect(row.getByTitle('Download the results (asks where first)')).toBeDisabled()
    await expect(row.getByTitle('scancel')).toBeDisabled()
    await expect(row.getByTitle('Remove from this list (files are not touched)')).toBeEnabled()
    await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeDisabled()
  })

  test('each action is enabled only where it makes sense', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [
      hpcJob({ id: 'r', name: 'running', state: 'RUNNING' }),
      hpcJob({ id: 'u', name: 'uploading', state: 'UPLOADING', slurm_id: null, remote_dir: null }),
      hpcJob({ id: 'f', name: 'fetching', fetch: { state: 'running', done_bytes: 10 } }),
    ] })
    await login(page, ctl)
    const running = jobRow(page, 'running')
    await expect(running.getByTitle('Show the Slurm log')).toBeEnabled()
    await expect(running.getByTitle('scancel')).toBeEnabled()
    await expect(running.getByTitle('Remove from this list (files are not touched)')).toBeDisabled()
    const uploading = jobRow(page, 'uploading')
    await expect(uploading.getByTitle('Show the Slurm log')).toBeDisabled()
    await expect(uploading.getByTitle('Download the results (asks where first)')).toBeDisabled()
    await expect(uploading.getByTitle('scancel')).toBeDisabled()
    const fetching = jobRow(page, 'fetching')
    await expect(fetching.getByTitle('Download the results (asks where first)')).toBeDisabled()
    await expect(fetching.getByTitle('scancel')).toBeDisabled()
  })

  test('the Slurm log is shown under the job ("(empty)" when empty)', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob(), hpcJob({ id: 'j2', name: 'chipB' })] })
    ctl.logs = { j1: 'ANSYS Electronics Desktop\nDone', j2: '' }
    await login(page, ctl)
    await jobRow(page, 'chipA').getByTitle('Show the Slurm log').click()
    await expect(jobRow(page, 'chipA').locator('pre.hpc-log')).toContainText('Done')
    await jobRow(page, 'chipB').getByTitle('Show the Slurm log').click()
    await expect(jobRow(page, 'chipB').locator('pre.hpc-log')).toHaveText('(empty)')
  })

  test('download asks first: shows the size and the folder, then fetches into the chosen folder and shows the final size', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob()] })
    ctl.fetchBytes = 2.5 * 1024 ** 3
    await login(page, ctl)
    const row = jobRow(page, 'chipA')
    await row.getByTitle('Download the results (asks where first)').click()
    const prompt = row.getByTestId('download-prompt')
    await expect(prompt).toContainText('2.5 GB')
    await expect(prompt).toContainText('SFTP over your SSH login')
    await expect(prompt.getByLabel('Download folder')).toHaveValue('D:\\chips')
    expect(ctl.calls('/jobs/j1/fetch')).toHaveLength(0) // nothing copied before the user confirms
    await prompt.getByLabel('Download folder').fill('E:\\results\\run1')
    await prompt.getByRole('button', { name: 'Download', exact: true }).click()
    await expect(row.locator('td').nth(5)).toContainText('done · 2.5 GB')
    await expect(row.locator('td').nth(5)).toContainText('saved in E:\\results\\run1')
    expect(ctl.calls('/jobs/j1/fetch')).toHaveLength(1)
    expect(ctl.calls('/jobs/j1/fetch')[0].body).toEqual({ dest_dir: 'E:\\results\\run1' })
    await expect(row.getByTestId('download-prompt')).toHaveCount(0)
  })

  test('downloading again into the same folder asks "replace?"; a new folder downloads straight away', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob()] })
    ctl.existing = { 'D:\\chips': [
      { name: 'chipA.aedtresults', path: 'D:\\chips\\chipA.aedtresults', kind: 'results', bytes: 2 * 1024 ** 3, modified: 1700000000 },
    ] }
    ctl.pickedFolder = 'F:\\fresh'
    await login(page, ctl)
    const row = jobRow(page, 'chipA')
    await row.getByTitle('Download the results (asks where first)').click()
    const prompt = row.getByTestId('download-prompt')
    await expect(prompt.getByLabel('Download folder')).toHaveValue('D:\\chips')
    await prompt.getByRole('button', { name: 'Download', exact: true }).click()
    const ask = prompt.getByRole('alertdialog', { name: 'Replace existing files?' })
    await expect(ask).toContainText('chipA.aedtresults')
    expect(ctl.calls('/jobs/j1/fetch')).toHaveLength(0) // nothing downloaded until the user answers
    await ask.getByRole('button', { name: /Choose another folder/ }).click() // opens the native folder dialog
    await expect(prompt.getByLabel('Download folder')).toHaveValue('F:\\fresh')
    await expect(ask).toHaveCount(0)
    await prompt.getByRole('button', { name: 'Download', exact: true }).click() // new folder: no question
    await expect(row.locator('td').nth(5)).toContainText('saved in F:\\fresh')
    expect(ctl.calls('/jobs/j1/fetch')[0].body).toEqual({ dest_dir: 'F:\\fresh' })
    // ... and Replace in the original folder goes ahead
    await row.getByTitle('Download the results (asks where first)').click()
    await row.getByTestId('download-prompt').getByRole('button', { name: 'Download', exact: true }).click()
    await row.getByRole('alertdialog').getByRole('button', { name: 'Replace', exact: true }).click()
    await expect.poll(() => ctl.calls('/jobs/j1/fetch').length).toBe(2)
    expect(ctl.calls('/jobs/j1/fetch')[1].body).toEqual({ dest_dir: 'D:\\chips' })
  })

  test('a different frequency sweep: the panel lists the project\'s setups, submits to the cluster (no upload) and the new job appears', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob()] })
    ctl.setups = { targets: [], designs: [{ name: 'HFSS_DrivenModal', type: 'HFSS', solution_type: 'HFSS Modal Network',
      setups: [{ name: 'Setup1', type: 'HfssDriven', enabled: true, sweeps: ['Sweep1'] }], optimetrics: [] }] }
    await login(page, ctl)
    const row = jobRow(page, 'chipA')
    await row.getByTitle('Solve a different frequency sweep on the cluster (no upload)').click()
    const panel = row.getByTestId('resweep-panel')
    await expect(panel).toContainText('nothing is uploaded')
    await expect(panel.getByLabel('Setup')).toContainText('HFSS_DrivenModal / Setup1 (sweeps: Sweep1)')
    await expect(panel.getByLabel('Sweep name')).toHaveValue('Sweep2')
    await panel.getByLabel('Sweep start').fill('3')
    await panel.getByLabel('Sweep stop').fill('9')
    await panel.getByLabel('Sweep points').fill('601')
    await panel.getByLabel('Sweep time limit').fill('01:00:00')
    await panel.getByRole('button', { name: /Submit sweep to Slurm/ }).click()
    await expect(page.locator('tr', { hasText: 'chipA + Sweep2' })).toBeVisible()
    await expect(panel).toHaveCount(0)
    const [req] = ctl.calls('/jobs/j1/resweep')
    expect(req.body).toEqual({ design: 'HFSS_DrivenModal', setup: 'Setup1', slurm: { time: '01:00:00' },
      sweep: { name: 'Sweep2', sweep_type: 'Interpolating', start: 3, stop: 9, points: 601, save_fields: false,
        interp_tol: 0.5, interp_max_solutions: 250 } }) // HFSS's own default tolerance, 0.5 % as on the HFSS tabs
    expect(ctl.calls('/submit')).toHaveLength(0) // not an upload / new submit
  })

  test('the new sweep keeps the first job\'s tasks, shows its memory from the log, and warns when tasks would not fit', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ opts: { partition: 'main', cpus: 64, mem: '256G', time: '04:00:00' } })] })
    ctl.memory = { adaptive_gb: 150, sweep_gb: 52.5, peak_solve_gb: 170, node_gb: 256 }
    ctl.setups = { targets: [], designs: [{ name: 'D', type: 'HFSS', solution_type: 'HFSS Modal Network',
      setups: [{ name: 'Setup1', type: 'HfssDriven', enabled: true, sweeps: [] }], optimetrics: [] }] }
    await login(page, ctl)
    const row = jobRow(page, 'chipA')
    await row.getByTitle('Solve a different frequency sweep on the cluster (no upload)').click()
    const panel = row.getByTestId('resweep-panel')
    await expect(panel.getByLabel('Tasks', { exact: true })).toHaveValue('1') // not split for you
    await expect(panel.getByTestId('resweep-memory')).toContainText('150 GB while meshing and adapting')
    await expect(panel.getByTestId('resweep-memory')).toContainText('first rebuilds the mesh and matrices')
    await expect(panel.getByTestId('resweep-memory-problem')).toHaveCount(0)
    await panel.getByLabel('Tasks', { exact: true }).fill('2')
    await panel.getByLabel('CPUs per task').fill('32')
    await expect(panel.getByTestId('resweep-memory-problem')).toContainText('2 tasks per node × 150 GB = 300 GB')
    await panel.getByLabel('Sweep type').selectOption('Discrete')
    await expect(panel.getByTestId('resweep-parallel')).toContainText('Every frequency point is independent')
    await expect(panel.getByLabel('Memory per node')).toHaveValue('256G') // the first job's memory
    await panel.getByLabel('Memory per node').fill('500G') // 2 x 150 GB fits now
    await expect(panel.getByTestId('resweep-memory-problem')).toHaveCount(0)
    await panel.getByRole('button', { name: /Submit sweep to Slurm/ }).click()
    await expect(page.locator('tr', { hasText: 'chipA + Sweep2' })).toBeVisible()
    const [req] = ctl.calls('/jobs/j1/resweep')
    expect(req.body.slurm).toEqual({ time: '04:00:00', ntasks: '2', cpus: '32', ntasks_per_node: '', mem: '500G', mem_per_cpu: '' })
  })

  test('the Slurm form says what runs in parallel and warns about many cores in a single task', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [] })
    await login(page, ctl)
    const hint = page.getByTestId('parallel-hint')
    await expect(hint).toContainText('1 task × 8 CPUs = 8 cores')
    await page.getByLabel('CPUs per task').fill('64')
    await expect(hint).toHaveClass(/warn/)
    await expect(hint).toContainText('AEDT solves one frequency point at a time')
    await expect(hint).toContainText('rebuilds the mesh and matrices in its own memory')
    await page.getByLabel('CPUs per task').fill('8')
    await page.getByLabel('Tasks (total)').fill('8')
    await expect(hint).not.toHaveClass(/warn/)
    await expect(hint).toContainText('8 tasks × 8 CPUs = 64 cores')
  })

  test('a new-sweep job that timed out is run again with more time, other cores and memory - nothing is added or uploaded', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ id: 'sw1', name: 'chipA + Sweep2', state: 'TIMEOUT', elapsed: '01:00:00', slurm_id: '3003',
      opts: { partition: 'main', cpus: 64, mem: '150G', time: '01:00:00' },
      resweep: { of: 'j1', design: 'HFSS_DrivenModal', setup: 'Setup1', sweep: { name: 'Sweep2', sweep_type: 'Interpolating' } } })] })
    ctl.memory = { adaptive_gb: 150, sweep_gb: 52.5, peak_solve_gb: 170, node_gb: 256 }
    await login(page, ctl)
    const row = jobRow(page, 'chipA + Sweep2')
    await row.getByTitle('Run this sweep again with a different time limit, cores or memory (nothing is uploaded)').click()
    const panel = row.getByTestId('resweep-panel')
    await expect(panel).toContainText('Run the sweep Sweep2 again')
    await expect(panel.getByTestId('rerun-note')).toContainText('This job ended TIMEOUT after 01:00:00')
    await expect(panel.getByLabel('Sweep name')).toHaveCount(0) // the sweep is already in the project
    await expect(panel.getByLabel('Sweep time limit')).toHaveValue('02:00:00') // doubled after a timeout
    await panel.getByLabel('Sweep time limit').fill('06:00:00')
    await panel.getByLabel('Memory per node').fill('240G')
    await panel.getByRole('button', { name: /Run again on Slurm/ }).click()
    await expect(page.locator('tr', { hasText: 'chipA + Sweep2 (again)' })).toBeVisible()
    await expect(panel).toHaveCount(0)
    const [req] = ctl.calls('/jobs/sw1/rerun')
    expect(req.body).toEqual({ slurm: { time: '06:00:00', mem: '240G', mem_per_cpu: '' } })
    expect(ctl.calls('/jobs/sw1/resweep')).toHaveLength(0)
    expect(ctl.calls('/submit')).toHaveLength(0)
  })

  test('the queue wait and the requested time show in gray under the state', async ({ page }) => {
    const nowS = Math.floor(Date.now() / 1000)
    await openHpc(page, { jobs: [
      hpcJob({ id: 'a', name: 'pending', state: 'PENDING', elapsed: null, queued_at: nowS - 3 * 3600 - 120, opts: { time: '04:00:00' } }),
      hpcJob({ id: 'b', name: 'running', state: 'RUNNING', wait_s: 5400, opts: { time: '08:00:00' } }),
      hpcJob({ id: 'c', name: 'unknown', state: 'COMPLETED' }),
    ] })
    const wait = (name) => jobRow(page, name).getByTestId('queue-wait')
    await expect(wait('pending')).toHaveText(/^waiting 3h 0[2-3]m · requested 04:00:00$/)
    await expect(wait('running')).toHaveText('waited 1h 30m · requested 08:00:00')
    await expect(wait('pending')).toHaveClass(/muted/)
    await expect(jobRow(page, 'unknown').getByTestId('queue-wait')).toHaveCount(0)
  })

  test('a failed sweep submit shows the reason in the panel and keeps it open', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob()] })
    ctl.resweepError = 'chipA.aedtresults is not in /scratch/alice/aedt_runs/chipA_1 on the cluster any more - submit the project again.'
    await login(page, ctl)
    const row = jobRow(page, 'chipA')
    await row.getByTitle('Solve a different frequency sweep on the cluster (no upload)').click()
    const panel = row.getByTestId('resweep-panel')
    await expect(panel.getByLabel('Design')).toBeVisible() // no setups from the mock: typed
    await panel.getByLabel('Design').fill('D')
    await panel.getByLabel('Setup').fill('S')
    await panel.getByRole('button', { name: /Submit sweep to Slurm/ }).click()
    await expect(panel.getByRole('alert')).toContainText('not in /scratch/alice/aedt_runs/chipA_1')
    await expect(panel.getByRole('button', { name: /Submit sweep to Slurm/ })).toBeEnabled()
  })

  test('Browse takes the folder from the native dialog; Cancel closes the prompt without downloading', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob()] })
    ctl.pickedFolder = 'F:\\big_disk'
    await login(page, ctl)
    const row = jobRow(page, 'chipA')
    await row.getByTitle('Download the results (asks where first)').click()
    const prompt = row.getByTestId('download-prompt')
    await expect(prompt.getByLabel('Download folder')).toHaveValue('D:\\chips')
    await prompt.getByRole('button', { name: /Browse/ }).click()
    await expect(prompt.getByLabel('Download folder')).toHaveValue('F:\\big_disk')
    await prompt.getByRole('button', { name: 'Cancel' }).click()
    await expect(row.getByTestId('download-prompt')).toHaveCount(0)
    expect(ctl.calls('/jobs/j1/fetch')).toHaveLength(0)
  })

  test('scancel cancels the job and the list is refreshed from Slurm', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ state: 'PENDING' })] })
    await login(page, ctl)
    page.once('dialog', (d) => d.accept())
    await jobRow(page, 'chipA').getByTitle('scancel').click()
    await expect(jobRow(page, 'chipA').locator('.hpc-state')).toHaveText('CANCELED')
    expect(ctl.calls('/jobs/j1/cancel')).toHaveLength(1)
    expect(ctl.calls('/jobs').some((r) => r.query.refresh === 'true')).toBe(true)
    await expect(jobRow(page, 'chipA').getByTitle('scancel')).toBeDisabled() // final now
  })

  test('forgetting a finished job removes it from the list', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ state: 'FAILED' })] })
    await jobRow(page, 'chipA').getByTitle('Remove from this list (files are not touched)').click()
    await expect(page.getByText('No HPC jobs yet.')).toBeVisible()
    expect(ctl.calls('/jobs/j1').some((r) => r.method === 'DELETE')).toBe(true)
  })

  test('Refresh asks Slurm for the current states', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ state: 'RUNNING' })] })
    await login(page, ctl)
    ctl.jobs[0].state = 'COMPLETED'
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(jobRow(page, 'chipA').locator('.hpc-state')).toHaveText('COMPLETED')
    expect(ctl.calls('/jobs').at(-1).query.refresh).toBe('true')
  })

  test('an action error goes to the banner without its status code', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ state: 'RUNNING' })] })
    await login(page, ctl)
    ctl.jobs = [] // the backend forgot the job -> "Unknown HPC job j1."
    page.once('dialog', (d) => d.accept())
    await jobRow(page, 'chipA').getByTitle('scancel').click()
    await expect(banner(page)).toHaveText('Unknown HPC job j1.')
  })

  test('while a job is in flight the list is polled every 5 s and updates by itself', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ state: 'RUNNING' })] })
    await expect(jobRow(page, 'chipA').locator('.hpc-state')).toHaveText('RUNNING')
    ctl.jobs[0].state = 'COMPLETED'
    await expect(jobRow(page, 'chipA').locator('.hpc-state')).toHaveText('COMPLETED', { timeout: 12_000 })
  })

  test('finished jobs are not polled', async ({ page }) => {
    const ctl = await openHpc(page, { jobs: [hpcJob({ state: 'COMPLETED' })] })
    await expect(jobRow(page, 'chipA')).toBeVisible()
    const before = ctl.calls('/jobs').length
    await page.waitForTimeout(6500)
    expect(ctl.calls('/jobs').length).toBe(before)
  })
})
