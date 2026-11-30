import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useDrc } from './useDrc.js'
import { markerBox } from './markers.js'

// useDrc: the result of a page's Run DRC button - running state, the answer or the (cleaned) error, and a run that
// was overtaken (by a newer run or by clear) is dropped.

const RESULT = { markers: [{ rule: 'MET.W.1' }], rules: [{ id: 'MET.W.1', count: 1 }], counts: { error: 1, warning: 0 }, truncated: false }

describe('useDrc', () => {
  it('starts empty, runs the check and keeps the result', async () => {
    const { result } = renderHook(() => useDrc())
    expect(result.current).toMatchObject({ result: null, running: false, error: null })
    let release
    const pending = new Promise((r) => { release = () => r(RESULT) })
    let done
    act(() => { done = result.current.run(() => pending) })
    expect(result.current.running).toBe(true)
    await act(async () => { release(); await done })
    expect(result.current).toMatchObject({ result: RESULT, running: false, error: null })
  })

  it('an error is shown without its status code, drops the old result, and clears on the next good run', async () => {
    const { result } = renderHook(() => useDrc())
    await act(async () => result.current.run(() => Promise.resolve(RESULT)))
    await act(async () => result.current.run(() => Promise.reject(new Error('400 The DRC rules in x.json cannot be used: nope'))))
    expect(result.current.error).toBe('The DRC rules in x.json cannot be used: nope')
    expect(result.current.result).toBeNull()
    await act(async () => result.current.run(() => Promise.resolve(RESULT)))
    expect(result.current.error).toBeNull()
    expect(result.current.result).toEqual(RESULT)
  })

  it('a run overtaken by a newer one is dropped', async () => {
    const { result } = renderHook(() => useDrc())
    let release
    const slow = () => new Promise((r) => { release = () => r({ ...RESULT, counts: { error: 9, warning: 0 } }) })
    let first
    act(() => { first = result.current.run(slow) })
    await act(async () => { await result.current.run(() => Promise.resolve(RESULT)) })
    await act(async () => { release(); await first })
    expect(result.current.result).toEqual(RESULT)
    expect(result.current.running).toBe(false)
  })

  it('clear forgets the result and drops a run still going (the layout changed under it)', async () => {
    const { result } = renderHook(() => useDrc())
    await act(async () => result.current.run(() => Promise.resolve(RESULT)))
    act(() => result.current.clear())
    expect(result.current.result).toBeNull()
    let release
    let run
    act(() => { run = result.current.run(() => new Promise((r) => { release = () => r(RESULT) })) })
    act(() => result.current.clear())
    await act(async () => { release(); await run })
    expect(result.current).toMatchObject({ result: null, running: false })
  })
})

describe('markerBox', () => {
  it('pads the marker around its center', () => {
    expect(markerBox({ bbox: [0, 0, 10, 4] })).toEqual([-10, -13, 20, 17])
  })

  it('a marker far smaller than the minimum is shown with at least that much around it', () => {
    const [x0, y0, x1, y1] = markerBox({ bbox: [0, 0, 0.001, 0.001] }, 10)
    expect(x1 - x0).toBeCloseTo(30)
    expect(y1 - y0).toBeCloseTo(30)
    const mm = markerBox({ bbox: [1, 1, 1, 1] }, 0.05)
    expect(mm[2] - mm[0]).toBeCloseTo(0.15) // the Design tab works in mm
  })
})

describe('what was checked', () => {
  it('is kept with the result (given as is or from the rule set) and goes with clear', async () => {
    const { result } = renderHook(() => useDrc())
    await act(async () => result.current.run(() => Promise.resolve(RESULT), (ruleset) => ({ design: 'd', ruleset: ruleset ?? 'default' })))
    expect(result.current.checked).toEqual({ design: 'd', ruleset: 'default' })
    await act(async () => result.current.run(() => Promise.resolve(RESULT), { design: 'g', ruleset: 'ground' }))
    expect(result.current.checked).toEqual({ design: 'g', ruleset: 'ground' })
    act(() => result.current.clear())
    expect(result.current.checked).toBeNull()
  })
})
