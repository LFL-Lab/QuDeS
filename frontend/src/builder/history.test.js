import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { pushHistory, redoHistory, startHistory, undoHistory, useHistory } from './history.js'

// Undo / redo of the Component builder (builder/history.js).
//
// The history is { past, present, future }. `present` is the definition that is drawn and saved.
// - push: the present goes to the end of the past, the new one becomes the present, the future is dropped; pushing the
//   very same object is not a step. At most 200 past steps are kept (the oldest go first).
// - undo / redo move one step back / forward; with nothing to undo / redo they change nothing.
// useHistory wraps this for the page and adds a `draft`: while the mouse drags or a field is typed in, setDraft shows the
// in-progress definition as `present` without touching the history (`committed` stays the last committed one and
// `dragging` is true); commit(next) makes it one step; cancelDraft drops it; undo / redo / reset also drop it. reset(next)
// starts a new history (opening another component).

describe('history steps', () => {
  it('push records the present and clears the future; the same object is not a step', () => {
    let h = startHistory('a')
    expect(h).toEqual({ past: [], present: 'a', future: [] })
    h = pushHistory(h, 'b')
    expect(h).toEqual({ past: ['a'], present: 'b', future: [] })
    expect(pushHistory(h, 'b')).toBe(h)
    h = undoHistory(h)
    expect(h).toEqual({ past: [], present: 'a', future: ['b'] })
    h = pushHistory(h, 'c')
    expect(h.future).toEqual([])
  })

  it('undo and redo walk the steps and stop at the ends', () => {
    let h = pushHistory(pushHistory(startHistory(1), 2), 3)
    h = undoHistory(undoHistory(h))
    expect(h.present).toBe(1)
    expect(undoHistory(h)).toBe(h)
    h = redoHistory(h)
    expect(h).toEqual({ past: [1], present: 2, future: [3] })
    h = redoHistory(h)
    expect(redoHistory(h)).toBe(h)
    expect(h.present).toBe(3)
  })

  it('keeps the last 200 steps', () => {
    let h = startHistory(0)
    for (let i = 1; i <= 250; i++) h = pushHistory(h, i)
    expect(h.past).toHaveLength(200)
    expect(h.past[0]).toBe(50)
    expect(h.present).toBe(250)
  })
})

describe('useHistory', () => {
  it('a draft is shown without being a step; commit makes it one; cancel drops it', () => {
    const { result } = renderHook(() => useHistory('a'))
    expect(result.current).toMatchObject({ present: 'a', committed: 'a', canUndo: false, canRedo: false, dragging: false })
    act(() => result.current.setDraft('a+'))
    expect(result.current).toMatchObject({ present: 'a+', committed: 'a', dragging: true, canUndo: false })
    act(() => result.current.cancelDraft())
    expect(result.current).toMatchObject({ present: 'a', dragging: false })
    act(() => result.current.setDraft('b-draft'))
    act(() => result.current.commit('b'))
    expect(result.current).toMatchObject({ present: 'b', committed: 'b', dragging: false, canUndo: true })
  })

  it('undo / redo drop a draft in progress and move through the steps', () => {
    const { result } = renderHook(() => useHistory('a'))
    act(() => result.current.commit('b'))
    act(() => result.current.setDraft('b?'))
    act(() => result.current.undo())
    expect(result.current).toMatchObject({ present: 'a', canUndo: false, canRedo: true, dragging: false })
    act(() => result.current.setDraft('a?'))
    act(() => result.current.redo())
    expect(result.current).toMatchObject({ present: 'b', canUndo: true, canRedo: false, dragging: false })
  })

  it('reset starts a new history', () => {
    const { result } = renderHook(() => useHistory('a'))
    act(() => result.current.commit('b'))
    act(() => result.current.setDraft('x'))
    act(() => result.current.reset('other'))
    expect(result.current).toMatchObject({ present: 'other', committed: 'other', canUndo: false, canRedo: false, dragging: false })
  })
})
