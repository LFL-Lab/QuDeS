// Undo and redo for the Component Builder.
//
// `present` is what is drawn and saved. While the mouse is dragging, a draft shows the in-progress result without
// touching the history, and `commit` turns it into one undo step.

import { useCallback, useState } from 'react'

// Most undo steps kept. Older ones are dropped.
const LIMIT = 200

/**
 * Records `next` as the new present. A value identical to the present adds no step.
 *
 * @param {{past: Array, present: *, future: Array}} h the history
 * @param {*} next the new present
 * @returns {{past: Array, present: *, future: Array}} the new history, with the redo steps cleared
 */
export function pushHistory(h, next) {
  if (next === h.present) return h
  return { past: [...h.past, h.present].slice(-LIMIT), present: next, future: [] }
}

/**
 * Steps back one undo step, or returns the history unchanged when there is nothing to undo.
 *
 * @param {{past: Array, present: *, future: Array}} h the history
 * @returns {{past: Array, present: *, future: Array}} the new history
 */
export function undoHistory(h) {
  if (!h.past.length) return h
  const previous = h.past[h.past.length - 1]
  return { past: h.past.slice(0, -1), present: previous, future: [h.present, ...h.future] }
}

/**
 * Steps forward one redo step, or returns the history unchanged when there is nothing to redo.
 *
 * @param {{past: Array, present: *, future: Array}} h the history
 * @returns {{past: Array, present: *, future: Array}} the new history
 */
export function redoHistory(h) {
  if (!h.future.length) return h
  return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) }
}

/**
 * Starts an empty history at `present`.
 *
 * @param {*} present the starting value
 * @returns {{past: Array, present: *, future: Array}} a history with no undo or redo steps
 */
export const startHistory = (present) => ({ past: [], present, future: [] })

/**
 * Holds an undoable value with a separate drag draft.
 *
 * @param {*} initial the starting value
 * @returns {object} `present` (the draft while dragging, else the committed value), `committed`, `canUndo`, `canRedo`,
 *   `dragging`, and the actions `commit`, `setDraft`, `cancelDraft`, `undo`, `redo` and `reset`. `reset` replaces
 *   everything (another component opened, a new sketch) and starts the history over.
 */
export function useHistory(initial) {
  const [history, setHistory] = useState(() => startHistory(initial))
  const [draft, setDraft] = useState(null)
  return {
    present: draft ?? history.present,
    committed: history.present,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    dragging: draft !== null,
    commit: useCallback((next) => {
      setDraft(null)
      setHistory((current) => pushHistory(current, next))
    }, []),
    setDraft,
    cancelDraft: useCallback(() => setDraft(null), []),
    undo: useCallback(() => {
      setDraft(null)
      setHistory(undoHistory)
    }, []),
    redo: useCallback(() => {
      setDraft(null)
      setHistory(redoHistory)
    }, []),
    reset: useCallback((next) => {
      setDraft(null)
      setHistory(startHistory(next))
    }, []),
  }
}
