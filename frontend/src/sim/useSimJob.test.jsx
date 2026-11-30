import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSimJob } from './useSimJob.js'

function respond(status, body) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const RUNNING = { id: 'abc', action: 'build', status: 'running', started_at: 0, finished_at: null, paths: {}, log: ['a'], result: null }

describe('useSimJob', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('a job the backend no longer knows (404) is marked lost and stops polling', async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.startsWith('/api/sim/jobs/current')) return respond(200, RUNNING)
      return respond(404, { detail: 'Unknown job.' })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useSimJob())
    await waitFor(() => expect(result.current.job?.status).toBe('running'))
    await waitFor(() => expect(result.current.job?.status).toBe('lost'), { timeout: 3000 })
    expect(result.current.running).toBe(false)
    expect(result.current.job.log).toEqual(['a']) // log so far is kept
    const calls = fetchMock.mock.calls.length
    await new Promise((r) => setTimeout(r, 1300))
    expect(fetchMock.mock.calls.length).toBe(calls) // no more polling
  })

  it('cancel on an unknown job marks it lost instead of erroring', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (url.startsWith('/api/sim/jobs/current')) return respond(200, RUNNING)
      if (opts?.method === 'POST') return respond(404, { detail: 'Unknown job.' })
      return respond(200, { ...RUNNING, log: [] })
    }))
    const { result } = renderHook(() => useSimJob())
    await waitFor(() => expect(result.current.job?.status).toBe('running'))
    await act(() => result.current.cancel())
    expect(result.current.job.status).toBe('lost')
    expect(result.current.error).toBeNull()
  })
})
