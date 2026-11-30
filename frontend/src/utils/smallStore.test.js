import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { createStore, useStoreValue } from './smallStore'

describe('smallStore', () => {
  it('re-renders readers on change, and a selecting reader only when its answer changes', () => {
    const store = createStore(null)
    let all = 0
    let mine = 0
    const a = renderHook(() => { all += 1; return useStoreValue(store) })
    const b = renderHook(() => { mine += 1; return useStoreValue(store, (h) => h === 'Q1') })
    act(() => store.set('R1'))
    act(() => store.set('R2'))
    expect(a.result.current).toBe('R2')
    expect(b.result.current).toBe(false)
    expect(mine).toBe(1) // never Q1: no re-render
    act(() => store.set('Q1'))
    expect(b.result.current).toBe(true)
    expect(mine).toBe(2)
    expect(all).toBe(4)
    act(() => store.set('Q1')) // the same value: nobody re-renders
    expect(all).toBe(4)
  })
})
