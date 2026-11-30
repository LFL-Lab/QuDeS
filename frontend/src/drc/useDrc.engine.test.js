import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { useDrc } from './useDrc.js'

// useDrc's `engine`: the DRC engine's state (/api/drc/status), asked again every 10 s; when it changes (a service
// that came up, rules unlocked) the rule sets are read again.

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useDrc engine', () => {
  it('asks how the engine stands, again every 10 s, and reads the rule sets again when that changes', async () => {
    vi.useFakeTimers()
    const states = ['stopped', 'stopped', 'running']
    const status = vi.spyOn(api.drc, 'status').mockImplementation(() => Promise.resolve({ state: states.shift() ?? 'running' }))
    const rulesets = vi.spyOn(api.drc, 'rulesets').mockResolvedValue([{ id: 'acme', label: 'Example foundry' }])
    const { result, unmount } = renderHook(() => useDrc())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.engine).toEqual({ state: 'stopped' })
    expect(rulesets).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(status).toHaveBeenCalledTimes(2)
    expect(rulesets).toHaveBeenCalledTimes(1) // no change, no new read
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(result.current.engine).toEqual({ state: 'running' })
    expect(rulesets).toHaveBeenCalledTimes(2) // the engine came up: its rule sets
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
    expect(status).toHaveBeenCalledTimes(3) // stopped asking once the page is gone
  })

  it('knows nothing when the backend does not answer', async () => {
    vi.spyOn(api.drc, 'status').mockRejectedValue(new Error('502 down'))
    vi.spyOn(api.drc, 'rulesets').mockResolvedValue([])
    const { result } = renderHook(() => useDrc())
    await act(async () => {})
    expect(result.current.engine).toBeNull()
  })
})
