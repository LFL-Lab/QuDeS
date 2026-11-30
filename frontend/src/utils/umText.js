// Lengths in the Design tab's text fields.
//
// The documents keep lengths as text with a unit ('30um', '6mm'), while the fields show a plain number of um, so a number
// can be erased and retyped without a unit in the way.

// um per unit.
const UNIT_UM = { um: 1, 'µm': 1, nm: 1e-3, mm: 1e3, cm: 1e4, m: 1e6 }
const LENGTH = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(um|µm|nm|mm|cm|m)\s*$/i

/**
 * The um a length text stands for.
 *
 * @param {string} text E.g. '30um', '0.5mm' or ' 6 µm'.
 * @returns {number|null} The length (um), or null when the text is not a length with a unit (a number alone, a name,
 *   a formula).
 */
export function lengthUm(text) {
  const match = LENGTH.exec(String(text ?? ''))
  // The case-insensitive flag also lets the Greek mu (U+03BC) through, which is not a key of UNIT_UM.
  return match ? Number(match[1]) * UNIT_UM[match[2].toLowerCase().replace('μ', 'µ')] : null
}

/** A number of um as the boxes show it: no unit, rounded to 1e-6 um to drop float noise. */
export const umShown = (um) => String(Math.round(um * 1e6) / 1e6)

/**
 * What typing text in a length box stores.
 *
 * @param {string} text The typed text.
 * @returns {string} '' for an empty box (the default again), '<number>um' for a number, else the text as typed, such
 *   as a design variable (cpw_width) or a formula.
 */
export function storedLength(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return ''
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(trimmed)) return `${Number(trimmed)}um`
  return trimmed
}
