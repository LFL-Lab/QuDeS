import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { useDrc } from './useDrc.js'

// The DRC panel's Highlight on canvas switches: errors and warnings are drawn or hidden separately, remembered in this
// browser, and a violation clicked in the list is drawn even when its severity is hidden.

const E1 = { rule: 'MET.W.1', severity: 'error' }
const E2 = { rule: 'MET.W.1', severity: 'error' }
const W1 = { rule: 'MET.S.1', severity: 'warning' }
const ALL = [E1, E2, W1]

beforeEach(() => localStorage.clear())

describe('highlight switches', () => {
  it('draw everything by default', () => {
    const { result } = renderHook(() => useDrc())
    expect(result.current.highlight).toEqual({ error: true, warning: true })
    expect(result.current.onCanvas(ALL)).toBe(ALL)
    expect(result.current.onCanvas(undefined)).toEqual([])
  })

  it('hide errors and warnings separately', () => {
    const { result } = renderHook(() => useDrc())
    act(() => result.current.setHighlight('warning', false))
    expect(result.current.onCanvas(ALL)).toEqual([E1, E2])
    act(() => result.current.setHighlight('error', false))
    expect(result.current.onCanvas(ALL)).toEqual([])
    act(() => result.current.setHighlight('warning', true))
    expect(result.current.onCanvas(ALL)).toEqual([W1])
  })

  it('still draw the violation clicked in the list', () => {
    const { result } = renderHook(() => useDrc())
    act(() => result.current.setHighlight('error', false))
    expect(result.current.onCanvas(ALL, E2)).toEqual([E2, W1])
  })

  it('are remembered for the next page', () => {
    const a = renderHook(() => useDrc())
    act(() => a.result.current.setHighlight('error', false))
    a.unmount()
    expect(renderHook(() => useDrc()).result.current.highlight).toEqual({ error: false, warning: true })
  })
})
