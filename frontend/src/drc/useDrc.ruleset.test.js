import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useDrc } from './useDrc.js'

// Picking another rule set makes what was found stale, like clear: the result and the error go, and a check still running is dropped.

const RESULT = { markers: [], rules: [], counts: { error: 0, warning: 0 } }

describe('useDrc setRuleset', () => {
  it('forgets the result and the error and drops a run still going', async () => {
    const { result } = renderHook(() => useDrc())
    await act(async () => result.current.run(() => Promise.reject(new Error('500 boom'))))
    expect(result.current.error).toBe('boom')
    act(() => result.current.setRuleset('other'))
    expect(result.current).toMatchObject({ result: null, error: null, running: false })
    let release
    const pending = new Promise((r) => { release = () => r(RESULT) })
    let done
    act(() => { done = result.current.run(() => pending) })
    expect(result.current.running).toBe(true)
    act(() => result.current.setRuleset('again'))
    expect(result.current.running).toBe(false)
    await act(async () => { release(); await done })
    expect(result.current).toMatchObject({ result: null, error: null, running: false })
    await act(async () => result.current.run(() => Promise.resolve(RESULT)))
    expect(result.current.result).toBe(RESULT)
  })
})

describe('useDrc ruleset', () => {
  it('a foundry picks its own deck, or its newest versioned one when it has none', async () => {
    const { api } = await import('../api/client.js')
    const { vi } = await import('vitest')
    const { setFoundries } = await import('../utils/foundry.js')
    setFoundries([{ id: 'acme', label: 'Acme' }])
    vi.spyOn(api.drc, 'status').mockResolvedValue({ state: 'running' })
    vi.spyOn(api.drc, 'rulesets').mockResolvedValue([{ id: 'alpha' }, { id: 'acme3' }, { id: 'acme3_1' }])
    const { result } = renderHook(() => useDrc())
    await act(async () => {})
    expect(result.current.ruleset).toBe('alpha') // nothing picked: the first
    act(() => result.current.setRuleset('acme'))
    expect(result.current.ruleset).toBe('acme3_1')
    act(() => result.current.setRuleset('alpha'))
    expect(result.current.ruleset).toBe('alpha')
    vi.restoreAllMocks()
    setFoundries([])
  })
})
