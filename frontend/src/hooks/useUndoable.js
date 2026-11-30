import { useCallback, useState } from 'react'

// Everything lives in one state object and every updater is pure. React calls updaters twice in StrictMode, and an
// updater that touched anything outside the state would lose history there.

/** Folds a pending drag into the history first, so undo and redo always start from a settled state. */
function settle(state, limit) {
  if (!state.dragging) return state
  if (state.base === state.present) return { ...state, dragging: false, base: undefined }
  return {
    present: state.present,
    past: [...state.past, state.base].slice(-limit),
    future: [],
    dragging: false,
    base: undefined,
  }
}

/**
 * A value with undo and redo.
 *
 * `set(next)` records a step. `set(next, { transient: true })` changes the value without one, for a drag where every
 * mouse move calls it. The next `commit()`, or the next recorded `set`, makes the whole drag a single step back to
 * the value it started from.
 *
 * @param {*} initial The first value, or a function returning it, called once.
 * @param {number} [limit=100] Most undo steps kept.
 * @returns {{value: *, set: function, commit: function, undo: function, redo: function, reset: function,
 *   canUndo: boolean, canRedo: boolean}} The current value and the controls. `set` accepts a value or an updater
 *   function. `reset(value)` replaces the value and forgets the history, for opening a file or New.
 */
export default function useUndoable(initial, limit = 100) {
  const [state, setState] = useState(() => ({
    present: typeof initial === 'function' ? initial() : initial,
    past: [],
    future: [],
    dragging: false,
    base: undefined, // the value before the current transient change began
  }))

  const set = useCallback(
    (next, { transient = false } = {}) =>
      setState((current) => {
        const value = typeof next === 'function' ? next(current.present) : next
        if (value === current.present) return current
        if (transient) {
          return { ...current, present: value, dragging: true, base: current.dragging ? current.base : current.present }
        }
        const from = current.dragging ? current.base : current.present
        return { present: value, past: [...current.past, from].slice(-limit), future: [], dragging: false, base: undefined }
      }),
    [limit],
  )

  const commit = useCallback(() => setState((current) => settle(current, limit)), [limit])

  const undo = useCallback(
    () =>
      setState((unsettled) => {
        const current = settle(unsettled, limit)
        if (!current.past.length) return current
        return {
          ...current,
          present: current.past[current.past.length - 1],
          past: current.past.slice(0, -1),
          future: [current.present, ...current.future],
        }
      }),
    [limit],
  )

  const redo = useCallback(
    () =>
      setState((unsettled) => {
        const current = settle(unsettled, limit)
        if (!current.future.length) return current
        return { ...current, present: current.future[0], past: [...current.past, current.present], future: current.future.slice(1) }
      }),
    [limit],
  )

  const reset = useCallback((value) => setState({ present: value, past: [], future: [], dragging: false, base: undefined }), [])

  return {
    value: state.present,
    set,
    commit,
    undo,
    redo,
    reset,
    canUndo: state.past.length > 0 || state.dragging,
    canRedo: state.future.length > 0,
  }
}
