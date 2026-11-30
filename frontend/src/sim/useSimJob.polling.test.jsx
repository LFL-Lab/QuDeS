// useSimJob drives the backend's single build job: on mount it picks up the
// current job (GET /sim/jobs/current), start() posts a new one, and while the
// job is 'running' it polls /sim/jobs/<id>?since=<lines logged so far (log_total)> every second,
// appending only the new log lines. Here the API client is mocked and timers
// are fake, so each poll is stepped explicitly.
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { useSimJob } from './useSimJob.js'

vi.mock('../api/client.js', () => ({
  api: { sim: { currentJob: vi.fn(), job: vi.fn(), startJob: vi.fn(), cancel: vi.fn() } },
}))

const job = (over = {}) => ({ id: 'j1', action: 'build', status: 'running', log: [], paths: {}, result: null, ...over })

// Let pending promise callbacks run (mount fetch, awaited API calls).
const flush = () => act(async () => {})
// Advance to the next poll and let its request settle.
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(1000) })

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  api.sim.currentJob.mockResolvedValue(null)
})
afterEach(() => vi.useRealTimers())

describe('useSimJob: picking up the current job on mount', () => {
  it('no current job: nothing to show, nothing polled', async () => {
    const { result } = renderHook(() => useSimJob())
    await flush()
    expect(result.current).toMatchObject({ job: null, error: null, running: false })
    await tick()
    expect(api.sim.job).not.toHaveBeenCalled()
  })

  it('a finished current job is shown but not polled', async () => {
    api.sim.currentJob.mockResolvedValue(job({ status: 'succeeded', log: ['done'] }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    expect(result.current.job).toMatchObject({ status: 'succeeded', log: ['done'] })
    await tick()
    expect(api.sim.job).not.toHaveBeenCalled()
  })

  it('a failing current-job request is ignored (backend down)', async () => {
    api.sim.currentJob.mockRejectedValue(new Error('502 Bad Gateway'))
    const { result } = renderHook(() => useSimJob())
    await flush()
    expect(result.current.job).toBeNull()
    expect(result.current.error).toBeNull()
  })

  it('a running job is polled with the log length, appending new lines until it finishes', async () => {
    api.sim.currentJob.mockResolvedValue(job({ log: ['a'] }))
    api.sim.job
      .mockResolvedValueOnce(job({ log: ['b', 'c'] }))
      .mockResolvedValueOnce(job({ status: 'succeeded', log: ['d'], result: { ok: true } }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    expect(result.current.running).toBe(true)

    await tick()
    expect(api.sim.job).toHaveBeenLastCalledWith('j1', 1)
    expect(result.current.job.log).toEqual(['a', 'b', 'c'])

    await tick()
    expect(api.sim.job).toHaveBeenLastCalledWith('j1', 3)
    expect(result.current.job).toMatchObject({ status: 'succeeded', log: ['a', 'b', 'c', 'd'], result: { ok: true } })
    expect(result.current.running).toBe(false)

    await tick()
    expect(api.sim.job).toHaveBeenCalledTimes(2) // stopped once finished
  })

  it('after a reload of a long job it asks from every line logged (dropped ones too), not from the kept log', async () => {
    // the server keeps the last 5,000 lines: 7,000 logged, the page gets the 5,000 kept ones
    api.sim.currentJob.mockResolvedValue(job({ log: Array(5000).fill('x'), log_total: 7000 }))
    api.sim.job.mockResolvedValueOnce(job({ log: ['new'], log_total: 7001 })).mockResolvedValue(job({ log_total: 7001 }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    await tick()
    expect(api.sim.job).toHaveBeenLastCalledWith('j1', 7000)
    expect(result.current.job.log).toHaveLength(5001)
    await tick()
    expect(api.sim.job).toHaveBeenLastCalledWith('j1', 7001)
    expect(result.current.job.log).toHaveLength(5001) // nothing shown twice
  })

  it('a quiet job still shows its elapsed time moving; within the same second nothing re-renders', async () => {
    api.sim.currentJob.mockResolvedValue(job({ elapsed_s: 10.2 }))
    api.sim.job.mockResolvedValueOnce(job({ elapsed_s: 10.7 })).mockResolvedValueOnce(job({ elapsed_s: 11.3 }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    const first = result.current.job
    await tick()
    expect(result.current.job).toBe(first) // same whole second: the same object
    await tick()
    expect(result.current.job.elapsed_s).toBe(11.3)
  })

  it('a transient poll error is reported and polling carries on', async () => {
    api.sim.currentJob.mockResolvedValue(job())
    api.sim.job.mockRejectedValueOnce(new Error('500 oops')).mockResolvedValueOnce(job({ status: 'succeeded' }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    await tick()
    expect(result.current.error).toBe('500 oops')
    expect(result.current.job.status).toBe('running')
    await tick()
    expect(result.current.job.status).toBe('succeeded')
  })

  it('a 404 while polling marks the job lost with an explanation', async () => {
    api.sim.currentJob.mockResolvedValue(job({ log: ['x'] }))
    api.sim.job.mockRejectedValue(new Error('404 Unknown job.'))
    const { result } = renderHook(() => useSimJob())
    await flush()
    await tick()
    expect(result.current.job.status).toBe('lost')
    expect(result.current.job.result).toMatchObject({ ok: false, error: expect.stringMatching(/backend restarted/) })
    expect(typeof result.current.job.finished_at).toBe('number')
    expect(result.current.job.log).toEqual(['x'])
  })

  it('a lost job keeps a result it already had', async () => {
    api.sim.currentJob.mockResolvedValue(job({ result: { ok: true, partial: 1 }, finished_at: 5 }))
    api.sim.job.mockRejectedValue(new Error('404 gone'))
    const { result } = renderHook(() => useSimJob())
    await flush()
    await tick()
    expect(result.current.job).toMatchObject({ status: 'lost', result: { ok: true, partial: 1 }, finished_at: 5 })
  })

  it('stops polling on unmount', async () => {
    api.sim.currentJob.mockResolvedValue(job())
    api.sim.job.mockResolvedValue(job())
    const { unmount } = renderHook(() => useSimJob())
    await flush()
    unmount()
    await tick()
    await tick()
    expect(api.sim.job).not.toHaveBeenCalled()
  })

  it('a poll in flight at unmount does not keep polling afterwards', async () => {
    api.sim.currentJob.mockResolvedValue(job())
    let resolve
    api.sim.job.mockImplementationOnce(() => new Promise((r) => { resolve = r })).mockResolvedValue(job())
    const { unmount } = renderHook(() => useSimJob())
    await flush()
    await tick() // first poll starts and hangs
    unmount()
    await act(async () => resolve(job()))
    await tick()
    await tick()
    expect(api.sim.job).toHaveBeenCalledTimes(1)
  })
})

describe('useSimJob: start and cancel', () => {
  it('start posts the settings and run flag, replaces the job and starts polling', async () => {
    api.sim.currentJob.mockResolvedValue(job({ id: 'old', status: 'succeeded', log: ['old log'] }))
    api.sim.startJob.mockResolvedValue(job({ id: 'j2', log: ['start'] }))
    api.sim.job.mockResolvedValue(job({ id: 'j2', status: 'succeeded', log: ['end'] }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    let ok
    await act(async () => { ok = await result.current.start({ s: 1 }, true) })
    expect(ok).toBe(true)
    expect(api.sim.startJob).toHaveBeenCalledWith({ s: 1 }, true)
    // The old job's log is not carried over.
    expect(result.current.job).toMatchObject({ id: 'j2', log: ['start'] })
    await tick()
    expect(api.sim.job).toHaveBeenCalledWith('j2', 1)
    expect(result.current.job.log).toEqual(['start', 'end'])
  })

  it('a failed start returns false and shows the message without the status code', async () => {
    api.sim.startJob.mockRejectedValue(new Error('409 A job is already running.'))
    const { result } = renderHook(() => useSimJob())
    await flush()
    let ok
    await act(async () => { ok = await result.current.start({}, false) })
    expect(ok).toBe(false)
    expect(result.current.error).toBe('A job is already running.')
    expect(result.current.job).toBeNull()
  })

  it('start clears a previous error; setError is exposed for callers', async () => {
    api.sim.startJob.mockResolvedValue(job({ status: 'succeeded' }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    act(() => result.current.setError('earlier'))
    expect(result.current.error).toBe('earlier')
    await act(async () => { await result.current.start({}, false) })
    expect(result.current.error).toBeNull()
  })

  it('cancel without a job does nothing', async () => {
    const { result } = renderHook(() => useSimJob())
    await flush()
    await act(() => result.current.cancel())
    expect(api.sim.cancel).not.toHaveBeenCalled()
  })

  it('cancel applies the returned job, whose log is the whole log (not appended twice)', async () => {
    api.sim.currentJob.mockResolvedValue(job({ log: ['a'] }))
    // the backend answers a cancel with the job's whole log (sim_jobs.cancel -> _public(job), since 0)
    api.sim.cancel.mockResolvedValue(job({ status: 'cancelled', log: ['a', 'canceled'] }))
    const { result } = renderHook(() => useSimJob())
    await flush()
    await act(() => result.current.cancel())
    expect(api.sim.cancel).toHaveBeenCalledWith('j1')
    expect(result.current.job).toMatchObject({ status: 'cancelled', log: ['a', 'canceled'] })
  })

  it('a cancel error other than 404 is shown as is', async () => {
    api.sim.currentJob.mockResolvedValue(job())
    api.sim.cancel.mockRejectedValue(new Error('500 AEDT hung'))
    const { result } = renderHook(() => useSimJob())
    await flush()
    await act(() => result.current.cancel())
    expect(result.current.error).toBe('500 AEDT hung')
    expect(result.current.job.status).toBe('running')
  })
})
