import { useCallback, useState } from 'react'

// The upper pane of a column holds between these shares of the column's height.
const MIN = 0.15
const MAX = 0.85

function read(key) {
  try {
    const value = Number(localStorage.getItem(key))
    return value >= MIN && value <= MAX ? value : null
  } catch {
    return null
  }
}

/**
 * The share of a column's height held by its upper pane, remembered per viewer in localStorage.
 *
 * @param {string} key localStorage key the share is kept under.
 * @returns {[?number, function(?number): void]} The share (0.15 to 0.85, or null for the page default) and a setter.
 *   The setter clamps to that range, and null forgets the saved value.
 */
export function useSplit(key) {
  const [fraction, setFraction] = useState(() => read(key))
  const update = useCallback(
    (value) => {
      const next = value === null ? null : Math.min(MAX, Math.max(MIN, value))
      setFraction(next)
      try {
        if (next === null) localStorage.removeItem(key)
        else localStorage.setItem(key, String(next))
      } catch {
        // Storage is unavailable, so the split just is not remembered.
      }
    },
    [key],
  )
  return [fraction, update]
}
