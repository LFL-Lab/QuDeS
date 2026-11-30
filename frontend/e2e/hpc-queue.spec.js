// HPC page (/hpc), part 4: "how many jobs are ahead of me?" for the chosen
// partition. All /api/hpc/* traffic is faked (see hpc-login.spec.js); the
// fake answers GET /hpc/queue?partition=<name> from ctl.queues.
//
// Rules
//   - Next to the Partition dropdown a "Queue on <partition>" line shows how
//     many jobs are waiting in that partition ("12 jobs ahead · 3 running";
//     "1 job ahead", "No jobs ahead"). It is what a job submitted right now
//     would wait behind: Slurm's PENDING jobs in the partition. The real
//     order also depends on priority, so it is an estimate.
//   - Partition dependent: choosing another partition asks again for that one.
//   - NOT polled: the value is read once when the login completes, once per
//     partition choice, and again only when the refresh button (aria-label
//     "Refresh queue") is pressed.
//   - Before login: "Connect to see the queue" and the button is disabled.
//   - A failure (e.g. squeue error) is shown in the line instead of a count.
//   - Under the count: the estimated wait until the cores of the job being set
//     up (CPUs per task x tasks, sent as ?cpus=) are free, when every job ahead
//     will be done, and the time allocated to the waiting / running jobs, with
//     a per-job list. All upper bounds (each job assumed to use its whole time
//     limit; Slurm's real order also depends on priority). The cores are those
//     at the time of the request: changing them does not ask again, Refresh does.
import { expect, test } from '@playwright/test'
import { mockHpc } from './pages-helpers.js'

const line = (page) => page.getByRole('group', { name: 'Jobs ahead in the queue' })
const text = (page) => line(page).locator('.hpc-queue-text')
const refresh = (page) => page.getByRole('button', { name: 'Refresh queue' })

async function openConnected(page, opts) {
  const ctl = await mockHpc(page, opts)
  await page.goto('/hpc')
  await expect(page.getByLabel('Host', { exact: true })).toHaveValue('login.cluster.edu')
  return ctl
}
async function login(page, ctl) {
  ctl.setStatus({ state: 'connected', host: 'login.cluster.edu' })
  await expect(page.getByRole('combobox', { name: 'Account' })).toBeVisible()
}

test('before login the line says to connect and nothing is asked', async ({ page }) => {
  const ctl = await openConnected(page)
  await expect(text(page)).toHaveText('Connect to see the queue')
  await expect(refresh(page)).toBeDisabled()
  expect(ctl.calls('/queue')).toHaveLength(0)
})

test('after login it shows the jobs ahead in the default partition (once)', async ({ page }) => {
  const ctl = await openConnected(page)
  await login(page, ctl)
  await expect(line(page)).toContainText('Queue on main')
  await expect(text(page)).toHaveText('12 jobs ahead · 3 running')
  expect(ctl.calls('/queue').map((r) => r.query.partition)).toEqual(['main'])
})

test('choosing another partition shows that partition\'s queue', async ({ page }) => {
  const ctl = await openConnected(page)
  await login(page, ctl)
  await expect(text(page)).toHaveText('12 jobs ahead · 3 running')
  await page.getByRole('combobox', { name: 'Partition' }).selectOption('gpu')
  await expect(line(page)).toContainText('Queue on gpu')
  await expect(text(page)).toHaveText('No jobs ahead · 1 running')
  expect(ctl.calls('/queue').map((r) => r.query.partition)).toEqual(['main', 'gpu'])
})

test('singular: "1 job ahead"', async ({ page }) => {
  const ctl = await openConnected(page, { queues: { main: { ahead: 1, running: 0 } } })
  await login(page, ctl)
  await expect(text(page)).toHaveText('1 job ahead · 0 running')
})

test('the refresh button asks again, and only then (no polling)', async ({ page }) => {
  const ctl = await openConnected(page)
  await login(page, ctl)
  await expect(text(page)).toHaveText('12 jobs ahead · 3 running')
  ctl.queues.main = { ahead: 5, running: 4 }
  await page.waitForTimeout(2500) // nothing re-reads it on its own
  await expect(text(page)).toHaveText('12 jobs ahead · 3 running')
  expect(ctl.calls('/queue')).toHaveLength(1)
  await refresh(page).click()
  await expect(text(page)).toHaveText('5 jobs ahead · 4 running')
  expect(ctl.calls('/queue')).toHaveLength(2)
})

test('a backend error is shown in place of the count and refresh can recover', async ({ page }) => {
  const ctl = await openConnected(page)
  ctl.queueError = 'squeue: error: Invalid partition'
  await login(page, ctl)
  await expect(text(page)).toContainText('Invalid partition')
  ctl.queueError = null
  await refresh(page).click()
  await expect(text(page)).toHaveText('12 jobs ahead · 3 running')
})

test('logging out clears it again', async ({ page }) => {
  const ctl = await openConnected(page)
  await login(page, ctl)
  await expect(text(page)).toHaveText('12 jobs ahead · 3 running')
  ctl.setStatus({ state: 'disconnected' })
  await expect(text(page)).toHaveText('Connect to see the queue')
  await expect(refresh(page)).toBeDisabled()
})

const times = (page) => page.getByTestId('queue-times')

test('shows the estimated wait, when everything ahead is done and the allocated time', async ({ page }) => {
  const ctl = await openConnected(page)
  await login(page, ctl)
  await expect(times(page)).toContainText('Est. wait for 8 cores: ≤ 2 h 30 m')
  await expect(times(page)).toContainText('all jobs ahead finished within 1 d 6 h')
  await expect(times(page)).toContainText('waiting jobs were allotted 2 d in total (longest 1 d)')
  await expect(times(page)).toContainText('running jobs end within 5 h 30 m')
  await expect(times(page)).toContainText('Upper bounds')
})

test('the time allocated to each job is listed', async ({ page }) => {
  const ctl = await openConnected(page)
  await login(page, ctl)
  await times(page).getByText(/Time allocated to each job/).click()
  await expect(times(page).getByRole('listitem')).toHaveText([
    'running · 8 cores · limit 1 d · 5 h 30 m left',
    'waiting · 16 cores · limit 1 d',
  ])
})

test('the request carries the cores of the job being set up; changing them needs a refresh', async ({ page }) => {
  const ctl = await openConnected(page)
  await page.getByLabel('Tasks (total)').fill('4')
  await login(page, ctl)
  await expect(text(page)).toHaveText('12 jobs ahead · 3 running')
  expect(ctl.calls('/queue')[0].query).toEqual({ partition: 'main', cpus: '32' }) // 8 CPUs x 4 tasks
  await page.getByLabel('CPUs per task').fill('16')
  await page.waitForTimeout(500)
  expect(ctl.calls('/queue')).toHaveLength(1)
  await refresh(page).click()
  await expect.poll(() => ctl.calls('/queue').at(-1).query.cpus).toBe('64')
  await expect(times(page)).toContainText('Est. wait for 64 cores') // (the fake echoes the cores it was asked for)
})

test('a partition with nothing ahead says the job could start right away', async ({ page }) => {
  const ctl = await openConnected(page)
  await login(page, ctl)
  await page.getByRole('combobox', { name: 'Partition' }).selectOption('gpu')
  await expect(times(page)).toContainText('could start right away')
  await expect(times(page)).toContainText('running jobs end within 1 h')
  await expect(times(page)).not.toContainText('waiting jobs were allotted')
})

test('no time lines before login or after an error', async ({ page }) => {
  const ctl = await openConnected(page)
  await expect(times(page)).toHaveCount(0)
  ctl.queueError = 'squeue: boom'
  await login(page, ctl)
  await expect(text(page)).toContainText('boom')
  await expect(times(page)).toHaveCount(0)
})
