import { StrictMode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import useUndoable from './useUndoable.js'

// useUndoable: a value with undo / redo. A drag changes it transiently on every mouse move and is one undo step.

describe('useUndoable', () => {
  it('starts from the value, or from what a function returns, with nothing to undo', () => {
    expect(renderHook(() => useUndoable(1)).result.current).toMatchObject({ value: 1, canUndo: false, canRedo: false })
    expect(renderHook(() => useUndoable(() => 'x')).result.current.value).toBe('x')
  })

  it('undoes and redoes recorded changes', () => {
    const { result } = renderHook(() => useUndoable(0))
    act(() => result.current.set(1))
    act(() => result.current.set(2))
    expect(result.current.value).toBe(2)
    act(() => result.current.undo())
    expect(result.current).toMatchObject({ value: 1, canUndo: true, canRedo: true })
    act(() => result.current.undo())
    act(() => result.current.undo()) // nothing left: harmless
    expect(result.current.value).toBe(0)
    act(() => result.current.redo())
    act(() => result.current.redo())
    act(() => result.current.redo())
    expect(result.current.value).toBe(2)
  })

  it('forgets the redo steps when something new is recorded, and ignores a change to the same value', () => {
    const { result } = renderHook(() => useUndoable(0))
    act(() => result.current.set(1))
    act(() => result.current.set(1))
    act(() => result.current.undo())
    expect(result.current.value).toBe(0)
    expect(result.current.canUndo).toBe(false)
    act(() => result.current.set(5))
    expect(result.current.canRedo).toBe(false)
  })

  it('makes a whole drag one step', () => {
    const { result } = renderHook(() => useUndoable(0))
    act(() => result.current.set(1, { transient: true }))
    act(() => result.current.set(2, { transient: true }))
    act(() => result.current.set(3, { transient: true }))
    expect(result.current.value).toBe(3)
    act(() => result.current.commit())
    act(() => result.current.undo())
    expect(result.current.value).toBe(0)
    expect(result.current.canUndo).toBe(false)
  })

  it('records an uncommitted drag when the next change arrives, and commits nothing when nothing moved', () => {
    const { result } = renderHook(() => useUndoable('a'))
    act(() => result.current.commit())
    expect(result.current.canUndo).toBe(false)
    act(() => result.current.set('b', { transient: true }))
    act(() => result.current.set('c'))
    act(() => result.current.undo())
    expect(result.current.value).toBe('a')
  })

  it('applies a function to the latest value and resets the history', () => {
    const { result } = renderHook(() => useUndoable(1))
    act(() => result.current.set((v) => v + 1))
    act(() => result.current.set((v) => v * 10))
    expect(result.current.value).toBe(20)
    act(() => result.current.reset(7))
    expect(result.current).toMatchObject({ value: 7, canUndo: false, canRedo: false })
  })

  it('undoes in the middle of a drag by going back to where the drag started', () => {
    const { result } = renderHook(() => useUndoable('a'))
    act(() => result.current.set('b', { transient: true }))
    act(() => result.current.set('c', { transient: true }))
    expect(result.current.canUndo).toBe(true)
    act(() => result.current.undo())
    expect(result.current.value).toBe('a')
    act(() => result.current.redo())
    expect(result.current.value).toBe('c')
  })

  it('keeps its history in StrictMode, where React runs every state updater twice', () => {
    const { result } = renderHook(() => useUndoable(0), { wrapper: StrictMode })
    act(() => result.current.set(1, { transient: true }))
    act(() => result.current.set(2, { transient: true }))
    act(() => result.current.commit())
    expect(result.current.canUndo).toBe(true)
    act(() => result.current.set(3))
    act(() => result.current.undo())
    expect(result.current.value).toBe(2)
    act(() => result.current.undo())
    expect(result.current.value).toBe(0)
    act(() => result.current.redo())
    expect(result.current.value).toBe(2)
  })

  it('limits how far back it remembers', () => {
    const { result } = renderHook(() => useUndoable(0, 3))
    for (let i = 1; i <= 6; i++) act(() => result.current.set(i))
    for (let i = 0; i < 10; i++) act(() => result.current.undo())
    expect(result.current.value).toBe(3)
  })
})
