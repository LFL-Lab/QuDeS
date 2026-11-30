// Shared by the Transmon design and Coherence pages: number formatting, their stored forms, and the circuit one page
// hands to the other through localStorage.

export const CIRCUIT_KEY = 'qudes.modules.transmon.circuit'

/**
 * Read a JSON object from localStorage over a set of defaults.
 *
 * @param {string} key
 * @param {object} base The defaults.
 * @returns {object} `base` overlaid with the stored object, or `base` alone when nothing usable is stored.
 */
export function loadStore(key, base) {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (stored && typeof stored === 'object') return { ...base, ...stored }
  } catch {
    // Storage is unavailable or holds bad JSON: use the defaults.
  }
  return base
}

/**
 * Write a value to localStorage as JSON, ignoring storage that is unavailable or full.
 *
 * @param {string} key
 * @param {*} value
 */
export function saveStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage is unavailable or full: the value is simply not kept.
  }
}

/** A number to `digits` significant figures, or '—' when it is not a number. */
export const num = (v, digits = 3) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toPrecision(digits))

/**
 * A time for display in the unit that reads best (µs, ms or s).
 *
 * @param {number|null} us The time in µs.
 * @returns {string} Such as "12.3 ms", or '∞' when there is no finite time.
 */
export function fmtTime(us) {
  if (us == null || !Number.isFinite(us)) return '∞'
  if (us >= 1e6) return `${(us / 1e6).toPrecision(3)} s`
  if (us >= 1e3) return `${(us / 1e3).toPrecision(3)} ms`
  return `${us.toPrecision(3)} µs`
}

/** A typed value as a number, or null when it is blank or not a number. */
export const numOrNull = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v))
