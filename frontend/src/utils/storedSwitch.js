import { useState } from 'react'

/**
 * A view switch remembered in this browser.
 *
 * Remembering is a convenience only: in a private window, or wherever storage fails, the switch still works but is
 * not remembered.
 *
 * @param {string} key The localStorage key.
 * @param {boolean} [initial=true] The state until it is first switched.
 * @returns {[boolean, function(boolean): void]} The state and its setter.
 */
export function useStoredSwitch(key, initial = true) {
  const [on, setOn] = useState(() => {
    try {
      const stored = localStorage.getItem(key)
      return stored === null ? initial : stored !== '0'
    } catch {
      return initial
    }
  })
  const set = (next) => {
    setOn(next)
    try {
      localStorage.setItem(key, next ? '1' : '0')
    } catch {
      // Storage unavailable (e.g. a private window): just not remembered.
    }
  }
  return [on, set]
}
