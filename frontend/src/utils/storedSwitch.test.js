import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useStoredSwitch } from './storedSwitch.js'

afterEach(() => localStorage.clear())

describe('a view switch remembered in the browser', () => {
  it('is on until switched off, and is remembered', () => {
    const a = renderHook(() => useStoredSwitch('k'))
    expect(a.result.current[0]).toBe(true)
    act(() => a.result.current[1](false))
    expect(a.result.current[0]).toBe(false)
    expect(renderHook(() => useStoredSwitch('k')).result.current[0]).toBe(false)
  })
})

describe('a view switch that starts off', () => {
  it('is off until switched on, and is remembered', () => {
    const a = renderHook(() => useStoredSwitch('off-key', false))
    expect(a.result.current[0]).toBe(false)
    act(() => a.result.current[1](true))
    expect(renderHook(() => useStoredSwitch('off-key', false)).result.current[0]).toBe(true)
  })
})
