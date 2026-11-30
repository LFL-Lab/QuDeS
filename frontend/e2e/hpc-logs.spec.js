// HPC page (/hpc), part 5: a job's Slurm output files - slurm-<id>.out and
// slurm-<id>.err - in the Jobs table. All /api/hpc/* traffic is faked (see
// hpc-login.spec.js); GET /hpc/jobs/<id>/log answers {log, err, out_path,
// err_path} from ctl.logs / ctl.errs.
//
// Rules
//   - The log button of a job opens both files under it (last 200 lines each,
//     titled with the file name); pressing it again hides them.
//   - An .err that does not exist (a job whose script wrote no error file)
//     gives one box and a note that the errors are in the .out; an existing
//     empty file shows "(empty)".
//   - The Jobs "Refresh" button asks Slurm for the states AND re-reads every
//     open log ("live sync on Refresh"). Nothing else re-reads them: not the
//     5 s poll that runs while a job is unfinished.
//   - A box follows the end of the log while it is scrolled to the bottom and
//     stays put when the user scrolled up.
import { expect, test } from '@playwright/test'
import { hpcJob, mockHpc } from './pages-helpers.js'

const jobRow = (page, name) => page.locator('table.hpc-jobs tbody tr', { has: page.getByRole('cell', { name, exact: false }).first() })
const logBtn = (page, name) => jobRow(page, name).getByRole('button', { name: /the Slurm log/ })
const boxes = (page, name) => jobRow(page, name).locator('pre.hpc-log')
const refresh = (page) => page.getByRole('button', { name: 'Refresh', exact: true })

async function openHpc(page, opts) {
  const ctl = await mockHpc(page, opts)
  await page.goto('/hpc')
  await expect(page.getByLabel('Host', { exact: true })).toHaveValue('login.cluster.edu')
  ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
  await expect(page.getByRole('combobox', { name: 'Account' })).toBeVisible()
  return ctl
}
const running = (over) => hpcJob({ state: 'RUNNING', elapsed: '00:41:28', ...over })

test('the log button shows the .out and .err files under the job, and hides them again', async ({ page }) => {
  const ctl = await openHpc(page, { jobs: [running()] })
  ctl.logs.j1 = 'ANSYS Electronics Desktop\nsolving'
  ctl.errs.j1 = 'Warning: mesh is coarse'
  await logBtn(page, 'chipA').click()
  await expect(boxes(page, 'chipA')).toHaveText(['ANSYS Electronics Desktop\nsolving', 'Warning: mesh is coarse'])
  await expect(jobRow(page, 'chipA').locator('.hpc-logtitle')).toHaveText(['slurm-1001.out', 'slurm-1001.err'])
  await expect(logBtn(page, 'chipA')).toHaveAttribute('aria-pressed', 'true')
  await logBtn(page, 'chipA').click()
  await expect(boxes(page, 'chipA')).toHaveCount(0)
  await expect(logBtn(page, 'chipA')).toHaveAttribute('title', 'Show the Slurm log')
})

test('an empty .err shows "(empty)"; a job with no .err file gets a note instead', async ({ page }) => {
  const ctl = await openHpc(page, { jobs: [running(), running({ id: 'j2', name: 'chipB', slurm_id: '1002' })] })
  ctl.logs = { j1: 'out a', j2: 'out b' }
  ctl.errs = { j1: '' } // j2 has no .err file
  await logBtn(page, 'chipA').click()
  await logBtn(page, 'chipB').click()
  await expect(boxes(page, 'chipA')).toHaveText(['out a', '(empty)'])
  await expect(boxes(page, 'chipB')).toHaveText(['out b'])
  await expect(jobRow(page, 'chipB')).toContainText('No separate .err file for this job')
})

test('Refresh re-reads the open logs (and asks Slurm), closed ones are left alone', async ({ page }) => {
  const ctl = await openHpc(page, { jobs: [running(), running({ id: 'j2', name: 'chipB', slurm_id: '1002' })] })
  ctl.logs = { j1: 'step 1', j2: 'b 1' }
  ctl.errs = { j1: '' }
  await logBtn(page, 'chipA').click()
  await expect(boxes(page, 'chipA')).toHaveText(['step 1', '(empty)'])
  expect(ctl.calls('/jobs/j1/log')).toHaveLength(1)

  ctl.logs.j1 = 'step 1\nstep 2\nstep 3'
  ctl.errs.j1 = 'Error: out of memory'
  ctl.logs.j2 = 'b 2'
  await refresh(page).click()
  await expect(boxes(page, 'chipA')).toHaveText(['step 1\nstep 2\nstep 3', 'Error: out of memory'])
  expect(ctl.calls('/jobs/j1/log')).toHaveLength(2)
  expect(ctl.calls('/jobs/j2/log')).toHaveLength(0) // chipB's log was never opened
  expect(ctl.calls('/jobs').some((r) => r.query.refresh === 'true')).toBe(true)
})

test('logs are not re-read by the 5 s poll - only by Refresh', async ({ page }) => {
  const ctl = await openHpc(page, { jobs: [running()] })
  await logBtn(page, 'chipA').click()
  await expect(boxes(page, 'chipA')).toHaveCount(1)
  const jobsBefore = ctl.calls('/jobs').length
  await expect.poll(() => ctl.calls('/jobs').length, { timeout: 15_000 }).toBeGreaterThan(jobsBefore) // the running job is polled
  expect(ctl.calls('/jobs/j1/log')).toHaveLength(1)
})

test('a box at its bottom follows new lines; one scrolled up stays where it is', async ({ page }) => {
  const ctl = await openHpc(page, { jobs: [running()] })
  const lines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')
  ctl.logs.j1 = lines(60)
  await logBtn(page, 'chipA').click()
  const out = boxes(page, 'chipA').first()
  await expect(out).toContainText('line 60')
  const atBottom = () => out.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 2)
  expect(await atBottom()).toBe(true) // opened at the end of the log

  ctl.logs.j1 = lines(80)
  await refresh(page).click()
  await expect(out).toContainText('line 80')
  await expect.poll(atBottom).toBe(true) // followed the new end

  await out.evaluate((el) => { el.scrollTop = 0 }) // the user reads from the top
  ctl.logs.j1 = lines(100)
  await refresh(page).click()
  await expect(out).toContainText('line 100')
  expect(await out.evaluate((el) => el.scrollTop)).toBe(0)
})

test('an unreadable log shows the error and leaves the other logs alone', async ({ page }) => {
  const ctl = await openHpc(page, { jobs: [running()] })
  await logBtn(page, 'chipA').click()
  await expect(boxes(page, 'chipA')).toHaveCount(1)
  ctl.jobs = [] // the job vanished backend-side: the log call now answers 400
  await refresh(page).click()
  await expect(page.locator('.banner-error')).toContainText('Unknown HPC job j1')
})
