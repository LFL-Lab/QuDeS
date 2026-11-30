// HPC page: "jobs ahead of me" for the chosen partition (GET /hpc/queue).
//
// Next to the Partition dropdown a status line "Queue on <partition>" shows
// how many jobs wait in that partition ("12 jobs ahead · 3 running").
//   - read once after login and once per partition choice, and again only via
//     the "Refresh queue" button - never on a timer;
//   - before login: "Connect to see the queue", button disabled, no request;
//   - an error from the backend replaces the count;
//   - under the count: the estimated wait until the cores of the job being
//     set up are free, when all jobs ahead are done, and the time allocated
//     to the waiting / running jobs (all upper bounds; see hpc/queueTime.js
//     and services/hpc.py simulate_queue). The request carries the job's
//     cores (CPUs per task x tasks) and is not repeated when they change.
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { login, mockHpcApi, pushStatus, renderHpc } from '../test-utils/hpcPage.jsx'

const status = () => screen.getByRole('group', { name: 'Jobs ahead in the queue' }).querySelector('.hpc-queue-text')
const refreshBtn = () => screen.getByRole('button', { name: 'Refresh queue' })

beforeEach(() => localStorage.clear())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function connected(overrides) {
  const m = mockHpcApi(overrides)
  renderHpc()
  await screen.findByDisplayValue('login.cluster.edu')
  login()
  return m
}

describe('jobs ahead of me', () => {
  it('before login: says to connect, button disabled, nothing requested', async () => {
    const m = mockHpcApi()
    renderHpc()
    await screen.findByDisplayValue('login.cluster.edu')
    expect(status()).toHaveTextContent('Connect to see the queue')
    expect(refreshBtn()).toBeDisabled()
    expect(m.queue).not.toHaveBeenCalled()
  })

  it('after login asks for the selected partition and shows the count', async () => {
    const m = await connected({ queue: async (partition) => ({ partition, ahead: 12, running: 3 }) })
    await waitFor(() => expect(status()).toHaveTextContent('12 jobs ahead · 3 running'))
    expect(m.queue).toHaveBeenCalledTimes(1)
    expect(m.queue).toHaveBeenCalledWith('main', 8) // default: 8 CPUs per task, 1 task
    expect(screen.getByRole('group', { name: 'Jobs ahead in the queue' })).toHaveTextContent('Queue on main')
  })

  it('wording: no jobs / one job', async () => {
    const answers = [{ ahead: 0, running: 2 }, { ahead: 1, running: 0 }]
    await connected({ queue: async (partition) => ({ partition, ...answers.shift() }) })
    await waitFor(() => expect(status()).toHaveTextContent('No jobs ahead · 2 running'))
    fireEvent.click(refreshBtn())
    await waitFor(() => expect(status()).toHaveTextContent('1 job ahead · 0 running'))
  })

  it('is partition dependent: another partition asks again for that one', async () => {
    const m = await connected({ queue: async (partition) => ({ partition, ahead: partition === 'gpu' ? 0 : 9, running: 1 }) })
    await waitFor(() => expect(status()).toHaveTextContent('9 jobs ahead'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Partition' }), { target: { value: 'gpu' } })
    await waitFor(() => expect(status()).toHaveTextContent('No jobs ahead · 1 running'))
    expect(m.queue.mock.calls.map((c) => c[0])).toEqual(['main', 'gpu'])
  })

  it('is not polled; only the refresh button asks again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const m = await connected()
    await waitFor(() => expect(status()).toHaveTextContent('4 jobs ahead · 2 running'))
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000) })
    expect(m.queue).toHaveBeenCalledTimes(1)
    m.queue.mockResolvedValue({ partition: 'main', ahead: 7, running: 2 })
    fireEvent.click(refreshBtn())
    await waitFor(() => expect(status()).toHaveTextContent('7 jobs ahead · 2 running'))
    expect(m.queue).toHaveBeenCalledTimes(2)
  })

  it('shows "Checking…" and disables the button while the request is out', async () => {
    let done
    await connected({ queue: () => new Promise((resolve) => { done = resolve }) })
    await waitFor(() => expect(status()).toHaveTextContent('Checking'))
    expect(refreshBtn()).toBeDisabled()
    await act(async () => done({ partition: 'main', ahead: 3, running: 0 }))
    expect(status()).toHaveTextContent('3 jobs ahead · 0 running')
    expect(refreshBtn()).toBeEnabled()
  })

  it('a backend error replaces the count (status code stripped)', async () => {
    await connected({ queue: () => Promise.reject(new Error('400 squeue failed: slurm down')) })
    await waitFor(() => expect(status()).toHaveTextContent('squeue failed: slurm down'))
    expect(status()).not.toHaveTextContent('400')
  })

  it('disconnecting goes back to "Connect to see the queue"', async () => {
    await connected()
    await waitFor(() => expect(status()).toHaveTextContent('4 jobs ahead'))
    pushStatus({ state: 'disconnected' })
    await waitFor(() => expect(status()).toHaveTextContent('Connect to see the queue'))
    expect(refreshBtn()).toBeDisabled()
  })

  describe('time allocated and ETA', () => {
    const Q = {
      partition: 'main', ahead: 2, running: 2, cpus: 8, capacity_cpus: 90,
      ahead_limit_total_s: 9000, ahead_limit_max_s: 7200, running_left_max_s: 10800,
      start_eta_s: 5400, done_eta_s: 10800, unlimited: false,
      jobs: [
        { state: 'RUNNING', cpus: 8, limit_s: 14400, left_s: 3600 },
        { state: 'PENDING', cpus: 16, limit_s: 7200, left_s: null },
      ],
    }
    const times = () => screen.getByTestId('queue-times')

    it('shows the estimated wait, the finish time and the allocated time', async () => {
      await connected({ queue: async () => Q })
      await waitFor(() => expect(times()).toHaveTextContent('Est. wait for 8 cores: ≤ 1 h 30 m'))
      expect(times()).toHaveTextContent('all jobs ahead finished within 3 h')
      expect(times()).toHaveTextContent('waiting jobs were allotted 2 h 30 m in total (longest 2 h)')
      expect(times()).toHaveTextContent('running jobs end within 3 h')
      expect(times()).toHaveTextContent('Upper bounds')
    })

    it('lists the time allocated to each job', async () => {
      await connected({ queue: async () => Q })
      await waitFor(() => expect(times()).toHaveTextContent('Time allocated to each job (2 of 4)')) // the list is capped: 2 of the 4 jobs came back
      const items = [...times().querySelectorAll('li')].map((li) => li.textContent)
      expect(items).toEqual([
        'running · 8 cores · limit 4 h · 1 h left',
        'waiting · 16 cores · limit 2 h',
      ])
    })

    it('says so when the job could start right away', async () => {
      await connected({ queue: async () => ({ ...Q, ahead: 0, running: 1, start_eta_s: 0, cpus: 1 }) })
      await waitFor(() => expect(times()).toHaveTextContent('Your job (1 core) could start right away'))
    })

    it('says so when the start cannot be estimated (unknown cores / no time limits)', async () => {
      await connected({ queue: async () => ({ ...Q, start_eta_s: null, done_eta_s: null, unlimited: true }) })
      await waitFor(() => expect(times()).toHaveTextContent("Start time can't be estimated (jobs without a time limit)"))
      expect(times()).not.toHaveTextContent('finished within')
    })

    it('asks with the cores of the job being set up, and does not ask again when they change', async () => {
      const m = mockHpcApi()
      renderHpc()
      await screen.findByDisplayValue('login.cluster.edu')
      fireEvent.change(screen.getByLabelText('Tasks (total)'), { target: { value: '4' } })
      login()
      await waitFor(() => expect(m.queue).toHaveBeenCalledWith('main', 32)) // 8 CPUs x 4 tasks
      fireEvent.change(screen.getByLabelText('CPUs per task'), { target: { value: '16' } })
      expect(m.queue).toHaveBeenCalledTimes(1)
      fireEvent.click(refreshBtn())
      await waitFor(() => expect(m.queue).toHaveBeenLastCalledWith('main', 64))
    })

    it('shows no queue times when the queue request fails', async () => {
      await connected({ queue: () => Promise.reject(new Error('400 boom')) })
      await waitFor(() => expect(status()).toHaveTextContent('boom'))
      expect(screen.queryByTestId('queue-times')).toBeNull()
    })
  })
})
