// Junction values as the builds write them ('10nH', '12 nH', '2fF'), as numbers in the unit a page shows.

// Factor from each SI prefix to nH.
const L_NH = { '': 1e9, m: 1e6, u: 1e3, µ: 1e3, n: 1, p: 1e-3, f: 1e-6 }
// Factor from each SI prefix to fF.
const C_FF = { '': 1e15, m: 1e12, u: 1e9, µ: 1e9, n: 1e6, p: 1e3, f: 1, a: 1e-3 }

// A value with an optional prefix and unit, in the unit `scale` converts to. A bare number, or one with a prefix but
// no unit letter, is taken as already in that unit. Null when unreadable; NaN for an unknown prefix with a unit.
function parse(v, unit, scale) {
  if (v == null || v === '') return null
  if (typeof v === 'number') return v
  const match = String(v).replace(/\s+/g, '').match(new RegExp(`^([-+0-9.eE]+)([munpfaµ]?)(${unit})?$`))
  if (!match || !Number.isFinite(Number(match[1]))) return null
  const [, number, prefix, unitLetter] = match
  let factor = 1
  if (unitLetter) factor = scale[prefix] ?? NaN
  return Number((Number(number) * factor).toPrecision(9))
}

/** An inductance in nH, a bare number being nH already; null when unreadable. */
export const ljNh = (v) => parse(v, 'H', L_NH)

/** A capacitance in fF, a bare number being fF already; null when unreadable. */
export const cjFf = (v) => parse(v, 'F', C_FF)
